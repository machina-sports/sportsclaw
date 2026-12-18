// A main loop that ends with tool results but no text gets one retry with tools
// off, instead of shipping "No response generated". Only the model, registry and
// tool bodies are stubbed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = mkdtempSync(join(tmpdir(), "sportsclaw-empty-reply-"));
for (const dir of ["memory", "schemas", "agents", "sessions"]) mkdirSync(join(root, dir), { recursive: true });
Object.assign(process.env, {
  HOME: root,
  SPORTSCLAW_MEMORY_DIR: join(root, "memory"),
  sportsclaw_SCHEMA_DIR: join(root, "schemas"),
  SPORTSCLAW_AGENTS_DIR: join(root, "agents"),
  SPORTSCLAW_SESSION_DIR: join(root, "sessions"),
  SPORTSCLAW_MEMORY_PROVIDER: "file",
});
for (const key of ["SPORTSCLAW_SKILLS", "sportsclaw_SKILLS", "SPORTSCLAW_MEMORY_BACKEND", "HINDSIGHT_BASE_URL"]) {
  delete process.env[key];
}
globalThis.AI_SDK_LOG_WARNINGS = false;

const { MockLanguageModelV3 } = await import("ai/test");
const { tool, jsonSchema } = await import("ai");
const { sportsclawEngine } = await import("../dist/engine.js");

after(() => rmSync(root, { recursive: true, force: true }));

const USAGE = { inputTokens: { total: 4, noCache: 4 }, outputTokens: { total: 2, text: 2 } };
const textOf = (messages) =>
  messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("\n"))).join("\n");
const isVerdictCall = (call) => /JSON verdict|fact-checker/.test(textOf(call.prompt.filter((m) => m.role === "system")));
const sawToolResult = (call) => call.prompt.some((m) => m.role === "tool");
const SCORES = JSON.stringify({ games: [{ home: "LAL", away: "MIA", score: "138-117" }] });
const ANSWER = ["Lakers ", "beat the Heat ", "138-117."];

const generated = (content) => ({
  content,
  finishReason: { unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
  usage: USAGE,
  warnings: [],
});


const isNudge = (call) => /You stopped without writing an answer/.test(textOf(call.prompt.filter((m) => m.role === "user")));

function makeEngine({ retryEmpty = false } = {}) {
  let seq = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async (call) => {
      if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
      if (isNudge(call)) {
        assert.equal(call.toolChoice?.type, "none");
        return generated(retryEmpty ? [] : [{ type: "text", text: ANSWER.join("") }]);
      }
      if (!sawToolResult(call) && (call.tools ?? []).length > 0) {
        return generated([{ type: "tool-call", toolCallId: `call_${++seq}`, toolName: "nba_get_scoreboard", input: "{}" }]);
      }
      // The model ends its turn after the tool result with no text.
      return generated([]);
    },
  });
  const engine = new sportsclawEngine({ thinkingBudget: 0 });
  engine.mainModel = model;
  engine.registry = {
    getInstalledSkills: () => ["nba"],
    getAllToolSpecs: () => [{ name: "nba_get_scoreboard", description: "NBA scores", input_schema: { type: "object", properties: {} } }],
    getSkillName: (name) => (name.startsWith("nba_") ? "nba" : undefined),
  };
  engine.buildTools = () => ({
    nba_get_scoreboard: tool({
      description: "NBA scores",
      inputSchema: jsonSchema({ type: "object", properties: {} }),
      execute: async () => SCORES,
    }),
  });
  engine.setToolAllowlist(["nba_get_scoreboard"]);
  return { engine, model };
}

const caller = { historyMode: "caller" };

describe("empty final reply", () => {
  it("asks once more with tools off and ships that answer", async () => {
    const { engine, model } = makeEngine();
    const text = await engine.run("Who won Heat at Lakers?", caller);
    assert.equal(text, "Lakers beat the Heat 138-117.");
    assert.equal(model.doGenerateCalls.filter(isNudge).length, 1);
  });

  it("still empty after the retry: the engine's own reply, and no second retry", async () => {
    const { engine, model } = makeEngine({ retryEmpty: true });
    const text = await engine.run("Who won Heat at Lakers?", caller);
    assert.doesNotMatch(text, /Lakers beat/);
    assert.equal(model.doGenerateCalls.filter(isNudge).length, 1);
  });

  it("a grounded retry answer replaces the draft in the history", async () => {
    const { engine } = makeEngine();
    engine.applyNumberGrounding = async () => "Lakers beat the Heat.";
    const text = await engine.run("Who won Heat at Lakers?", caller);
    assert.equal(text, "Lakers beat the Heat.");
    const history = textOf(engine.messages.filter((m) => m.role === "assistant"));
    assert.match(history, /Lakers beat the Heat\./);
    assert.doesNotMatch(history, /138-117/);
  });
});

describe("tool budget", () => {
  async function runBudget(t, { limit, batch, maxTurns = 25, empty = false, ignore = false, overflow = false }) {
    const old = process.env.SPORTSCLAW_TOOL_BUDGET;
    t.after(() => {
      if (old === undefined) delete process.env.SPORTSCLAW_TOOL_BUDGET;
      else process.env.SPORTSCLAW_TOOL_BUDGET = old;
    });
    process.env.SPORTSCLAW_TOOL_BUDGET = String(limit);
    let seq = 0, executed = 0, stops = 0;
    const { engine } = makeEngine();
    engine.config.maxTurns = maxTurns;
    engine.mainModel = new MockLanguageModelV3({
      doGenerate: async (call) => {
        if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
        if (call.toolChoice?.type === "none" || !call.tools?.length) {
          stops++;
          if (overflow && stops === 1) throw new Error("Token limit exceeded");
          if (empty && stops === 1) return generated([]);
          if (!ignore || stops > 1) return generated([{ type: "text", text: ANSWER.join("") }]);
        }
        return generated(Array.from({ length: batch }, () => ({
          type: "tool-call", toolCallId: "call_" + ++seq, toolName: "nba_get_scoreboard", input: "{}",
        })));
      },
    });
    engine.buildTools = () => ({
      nba_get_scoreboard: tool({
        description: "NBA scores",
        inputSchema: jsonSchema({ type: "object", properties: {} }),
        execute: async () => (executed++, SCORES),
      }),
    });
    const errors = t.mock.method(console, "error", () => {});
    const progress = [];
    const text = await engine.run("Who won Heat at Lakers?", { ...caller, onProgress: event => progress.push(event) });
    const logged = errors.mock.calls.map(({ arguments: [line] }) => line).filter(line => line.startsWith("[sportsclaw] tool_budget "));
    assert.equal(text, ANSWER.join(""));
    assert.equal(executed, limit);
    assert.equal(logged.length, 1, "one tool_budget line per answer");
    assert.match(logged[0], new RegExp(`"used":${limit},"max":${limit}`));
    assert.deepEqual(progress.filter(event => event.type === "tool_budget"), [{ type: "tool_budget" }]);
    assert.equal(stops, empty || ignore || overflow ? 2 : 1);
  }

  it("caps parallel calls even mid-batch", (t) => runBudget(t, { limit: 5, batch: 2 }));
  it("caps the very first batch even on short runs", (t) => runBudget(t, { limit: 1, batch: 20, maxTurns: 3 }));
  it("keeps tools off across empty-reply recovery", (t) => runBudget(t, { limit: 1, batch: 1, empty: true }));
  it("keeps the same cap after a token overflow retry", (t) => runBudget(t, { limit: 1, batch: 1, overflow: true }));
  it("blocks extra executions if the model ignores toolChoice", (t) => runBudget(t, { limit: 1, batch: 1, ignore: true }));
});

describe("withoutUnansweredToolCalls", () => {
  it("drops a call with no result, keeps answered, approval-pending and provider-executed calls", async () => {
    const { withoutUnansweredToolCalls } = await import("../dist/engine.js");
    const kept = withoutUnansweredToolCalls([
      { role: "assistant", content: [
        { type: "text", text: "Checking." },
        { type: "tool-call", toolCallId: "a", toolName: "x", input: {} },
        { type: "tool-call", toolCallId: "b", toolName: "y", input: {} },
        { type: "tool-call", toolCallId: "c", toolName: "z", input: {} },
        { type: "tool-approval-request", approvalId: "ap", toolCallId: "c" },
        { type: "tool-call", toolCallId: "d", toolName: "web", input: {}, providerExecuted: true },
        { type: "tool-result", toolCallId: "d", toolName: "web", output: { type: "text", value: "ok" } },
      ] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "x", output: { type: "text", value: "1" } }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "e", toolName: "y", input: {} }] },
    ]);
    assert.equal(kept.length, 2);
    assert.deepEqual(kept[0].content.map((p) => p.toolCallId ?? p.type), ["text", "a", "c", "c", "d", "d"]);
    assert.equal(kept[1].role, "tool");
  });
});
