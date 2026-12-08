// Approval buttons for Discord/Telegram (#98): the pending-approval registry,
// and the round trip through a real engine run (gated call → prompt → button
// press → the run continues and the exact call executes, or is denied).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  APPROVAL_BUTTONS,
  PendingApprovals,
  approvalButtonId,
  describeOutcome,
  formatApprovalPrompt,
  parseApprovalButton,
} from "../dist/listeners/approvals.js";

describe("PendingApprovals", () => {
  it("opens nothing without approvers, so the gate denies as before", () => {
    const pending = new PendingApprovals();
    assert.equal(pending.open(null), null);
    assert.equal(pending.open(new Set()), null);
    assert.equal(pending.size, 0);
  });

  it("only a listed approver settles a request, once", async () => {
    const pending = new PendingApprovals();
    const opened = pending.open(new Set(["111", "222"]));
    assert.match(opened.id, /^[a-f0-9]{8}$/);
    assert.equal(pending.answer(opened.id, "999", "allow-once"), "forbidden");
    assert.equal(pending.size, 1, "a forbidden press leaves the request open");
    assert.equal(pending.answer(opened.id, "222", "allow-always"), "resolved");
    assert.deepEqual(await opened.outcome, { decision: "allow-always", approver: "222" });
    assert.equal(pending.answer(opened.id, "111", "deny"), "unknown", "a settled request cannot be answered again");
    assert.equal(pending.size, 0);
  });

  it("denies when nobody answers in time, and on cancel", async () => {
    const pending = new PendingApprovals(20);
    const timed = pending.open(new Set(["111"]));
    assert.deepEqual(await timed.outcome, { decision: "deny" });
    assert.equal(pending.answer(timed.id, "111", "allow-once"), "unknown");

    const registry = new PendingApprovals();
    const cancelled = registry.open(new Set(["111"]));
    registry.cancel(cancelled.id);
    assert.deepEqual(await cancelled.outcome, { decision: "deny" });
  });
});

describe("approval buttons and prompt", () => {
  it("button ids round-trip and reject anything else", () => {
    for (const { decision } of APPROVAL_BUTTONS) {
      const id = approvalButtonId("a1b2c3d4", decision);
      assert.ok(id.length <= 64, "fits Telegram callback_data");
      assert.deepEqual(parseApprovalButton(id), { id: "a1b2c3d4", decision });
    }
    for (const bad of ["sc_apr_a1b2c3d4_x", "sc_apr_A1B2C3D4_o", "sc_apr_a1b2_o", "sc_ask_a1b2c3d4_o", "sc_apr_a1b2c3d4_o_extra"]) {
      assert.equal(parseApprovalButton(bad), null, bad);
    }
  });

  it("shows the whole description or nothing", () => {
    const text = formatApprovalPrompt("execute_command", "Execute command: ls -la", 2000);
    assert.match(text, /Approval required: execute_command/);
    assert.match(text, /Execute command: ls -la/);
    assert.match(text, /Only allowed users can answer/);
    assert.equal(formatApprovalPrompt("execute_command", "x".repeat(5000), 2000), null, "too long to show in full is denied");

    const fenced = formatApprovalPrompt("execute_command", "echo ```oops```", 2000, { codeBlock: true });
    assert.equal(fenced.match(/```/g).length, 2, "the description cannot close the code block");
  });

  it("describes how a request ended", () => {
    assert.match(describeOutcome("write_file", { decision: "allow-once", approver: "222" }), /write_file allowed once by 222/);
    assert.match(describeOutcome("write_file", { decision: "deny", approver: "222" }), /write_file denied by 222/);
    assert.match(describeOutcome("write_file", { decision: "deny" }), /expired or was cancelled: denied/);
  });
});

// ---------------------------------------------------------------------------
// Round trip through a real engine run
// ---------------------------------------------------------------------------

const engineUrl = new URL("../dist/engine.js", import.meta.url).href;
const approvalsUrl = new URL("../dist/listeners/approvals.js", import.meta.url).href;
const aiTestUrl = import.meta.resolve("ai/test");

function runIsolated() {
  const home = mkdtempSync(join(tmpdir(), "chat-approval-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key) && !/^(SPORTSCLAW|MACHINA)_/.test(key)));
  env.HOME = home;
  env.SPORTSCLAW_MEMORY_BACKEND = "file";
  env.OPENAI_COMPATIBLE_BASE_URL = "http://127.0.0.1:9/v1";
  const code = `
    import assert from 'node:assert/strict';
    const { sportsclawEngine } = await import(${JSON.stringify(engineUrl)});
    const { PendingApprovals, approvalButtonId } = await import(${JSON.stringify(approvalsUrl)});
    const { MockLanguageModelV3 } = await import(${JSON.stringify(aiTestUrl)});
    const usage = {inputTokens:{total:10},outputTokens:{total:5},totalTokens:{total:15},reasoningTokens:{total:undefined}};

    // The model asks to run one command, then answers with what the tool returned.
    function engineFor(command) {
      const seen = [];
      const engine = new sportsclawEngine({provider:'openai-compatible', model:'synthetic', toolAllowlist:['execute_command']});
      engine.mainModel = new MockLanguageModelV3({doGenerate: async (options) => {
        const results = options.prompt.filter((m) => m.role === 'tool').flatMap((m) => m.content);
        if (!options.tools?.some((t) => t.name === 'execute_command')) {
          return {content:[{type:'text', text:'{"isValid":true,"discrepancies":[]}'}], finishReason:{unified:'stop', raw:undefined}, usage, warnings:[]};
        }
        if (results.length === 0) {
          return {content:[{type:'tool-call', toolCallId:'c1', toolName:'execute_command', input:JSON.stringify({command})}],
            finishReason:{unified:'tool-calls', raw:undefined}, usage, warnings:[]};
        }
        seen.push(JSON.stringify(results[0].output));
        return {content:[{type:'text', text:'DONE'}], finishReason:{unified:'stop', raw:undefined}, usage, warnings:[]};
      }});
      return {engine, seen};
    }

    // A listener stand-in: opens a pending request, "renders" it, and hands back
    // the request id so the test can press buttons while the run waits.
    function listener(approvers) {
      const pending = new PendingApprovals();
      const prompts = [];
      let onPrompt;
      const shown = new Promise((resolve) => { onPrompt = resolve; });
      const requestApproval = async (action, description) => {
        const opened = pending.open(approvers);
        if (!opened) return 'deny';
        prompts.push({action, description, button: approvalButtonId(opened.id, 'allow-once')});
        onPrompt(opened.id);
        return (await opened.outcome).decision;
      };
      return {pending, prompts, shown, requestApproval};
    }

    const out = {};
    // One user throughout (allow-always rules are per platform user); a fresh session per run.
    let session = 0;
    const opts = (requestApproval) => ({userId:'discord-111', sessionId:'s' + (++session), platform:'discord', chatId:'c', requestApproval});

    // allow-once: a stranger's press is refused, the approver's lets the exact command run.
    {
      const {engine, seen} = engineFor('echo APPROVED_MARKER');
      const ui = listener(new Set(['111']));
      const run = engine.run('run it', opts(ui.requestApproval));
      const id = await ui.shown;
      assert.equal(ui.pending.answer(id, '999', 'allow-once'), 'forbidden');
      assert.equal(ui.pending.answer(id, '111', 'allow-once'), 'resolved');
      await run;
      assert.equal(ui.prompts[0].action, 'execute_command');
      assert.equal(ui.prompts[0].description, 'Execute command: echo APPROVED_MARKER');
      assert.match(seen[0], /APPROVED_MARKER/, 'the approved command ran and its output reached the model');
      out.once = true;
    }

    // deny: the command never runs and the model sees a denial.
    {
      const {engine, seen} = engineFor('echo DENIED_MARKER');
      const ui = listener(new Set(['111']));
      const run = engine.run('run it', opts(ui.requestApproval));
      ui.pending.answer(await ui.shown, '111', 'deny');
      await run;
      assert.match(seen[0], /execute_command denied/);
      assert.doesNotMatch(seen[0], /stdout/, 'the command did not run');
      out.deny = true;
    }

    // No approvers (ALLOWED_USERS unset): no prompt, denied as before.
    {
      const {engine, seen} = engineFor('echo NOBODY');
      const ui = listener(null);
      await engine.run('run it', opts(ui.requestApproval));
      assert.equal(ui.prompts.length, 0);
      assert.match(seen[0], /execute_command denied/);
      assert.doesNotMatch(seen[0], /stdout/);
      out.noApprovers = true;
    }

    // allow-always: persisted for this platform user, so the next run does not ask.
    {
      const first = engineFor('echo ALWAYS_ONE');
      const ui = listener(new Set(['111']));
      const run = first.engine.run('run it', opts(ui.requestApproval));
      ui.pending.answer(await ui.shown, '111', 'allow-always');
      await run;
      assert.match(first.seen[0], /ALWAYS_ONE/);

      const second = engineFor('echo ALWAYS_TWO');
      const ui2 = listener(new Set(['111']));
      await second.engine.run('run it', opts(ui2.requestApproval));
      assert.equal(ui2.prompts.length, 0, 'no second prompt');
      assert.match(second.seen[0], /ALWAYS_TWO/);
      out.always = true;
    }

    console.log(JSON.stringify(out));
  `;
  try {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 60000 });
    return JSON.parse(output.trim().split("\n").at(-1));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it("a gated call waits for a button press and runs exactly what was approved", () => {
  assert.deepEqual(runIsolated(), { once: true, deny: true, noApprovers: true, always: true });
});
