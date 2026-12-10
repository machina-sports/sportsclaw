// SPORTSCLAW_EVIDENCE_CHECK=background: with a flag-only checker, the answer is
// returned before the fact-check finishes; the check still runs and lands in the
// trace before the next turn starts. Only the model, registry and tools are stubbed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

const root = mkdtempSync(join(tmpdir(), "sportsclaw-bg-check-"));
for (const dir of ["memory", "schemas", "agents", "sessions"]) mkdirSync(join(root, dir), { recursive: true });
Object.assign(process.env, {
  HOME: root,
  SPORTSCLAW_MEMORY_DIR: join(root, "memory"),
  sportsclaw_SCHEMA_DIR: join(root, "schemas"),
  SPORTSCLAW_AGENTS_DIR: join(root, "agents"),
  SPORTSCLAW_SESSION_DIR: join(root, "sessions"),
  SPORTSCLAW_MEMORY_PROVIDER: "file",
});
for (const key of ["SPORTSCLAW_SKILLS", "sportsclaw_SKILLS", "SPORTSCLAW_MEMORY_BACKEND", "HINDSIGHT_BASE_URL", "SPORTSCLAW_EVIDENCE_ACTION", "SPORTSCLAW_EVIDENCE_VERIFIER"]) {
  delete process.env[key];
}
globalThis.AI_SDK_LOG_WARNINGS = false;

const { MockLanguageModelV3 } = await import("ai/test");
const { tool, jsonSchema } = await import("ai");
const { sportsclawEngine } = await import("../dist/engine.js");

after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { delete process.env.SPORTSCLAW_EVIDENCE_CHECK; });

const USAGE = { inputTokens: { total: 4, noCache: 4 }, outputTokens: { total: 2, text: 2 } };
const textOf = (messages) =>
  messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("\n"))).join("\n");
const isVerdictCall = (call) => /JSON verdict|fact-checker/.test(textOf(call.prompt.filter((m) => m.role === "system")));
const sawToolResult = (call) => call.prompt.some((m) => m.role === "tool");
const SCORES = JSON.stringify({ games: [{ home: "LAL", away: "MIA", score: "138-117" }] });
const generated = (content) => ({
  content,
  finishReason: { unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
  usage: USAGE,
  warnings: [],
});

function makeEngine(checkMs) {
  const log = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (call) => {
      if (isVerdictCall(call)) {
        log.push("check_start");
        await new Promise((r) => setTimeout(r, checkMs));
        log.push("check_end");
        return generated([{ type: "text", text: JSON.stringify({ isValid: false, discrepancies: [{ claim: "138-117", evidence: "x", severity: "high" }] }) }]);
      }
      if (!sawToolResult(call) && (call.tools ?? []).length > 0) {
        return generated([{ type: "tool-call", toolCallId: "call_1", toolName: "nba_get_scoreboard", input: "{}" }]);
      }
      return generated([{ type: "text", text: "Lakers beat the Heat 138-117." }]);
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
  return { engine, log };
}

describe("fact-check after the answer", () => {
  it("returns the answer before a flag-only check finishes, then records the check", async () => {
    process.env.SPORTSCLAW_EVIDENCE_CHECK = "background";
    const { engine, log } = makeEngine(150);
    const answer = await engine.run("Who won Lakers vs Heat?");
    log.push("answered");
    assert.match(answer, /138-117/);
    assert.ok(!log.includes("check_end"), `answer before the check ends: ${log}`);
    await engine.settleDeferredMemory(5_000);
    assert.deepEqual(log.filter((e) => e !== "check_start"), ["answered", "check_end"]);
    assert.equal(engine.lastRunTrace?.verification?.outcome, "flagged");
  });

  it("also runs a flag-action check after the answer", async () => {
    process.env.SPORTSCLAW_EVIDENCE_CHECK = "background";
    process.env.SPORTSCLAW_EVIDENCE_ACTION = "flag";
    try {
      const { engine, log } = makeEngine(150);
      const answer = await engine.run("Who won Lakers vs Heat?");
      log.push("answered");
      assert.match(answer, /138-117/);
      assert.ok(!log.includes("check_end"), `answer before the check ends: ${log}`);
      await engine.settleDeferredMemory(5_000);
      assert.equal(engine.lastRunTrace?.verification?.outcome, "flagged");
    } finally {
      delete process.env.SPORTSCLAW_EVIDENCE_ACTION;
    }
  });

  it("waits for the check by default", async () => {
    const { engine, log } = makeEngine(50);
    const answer = await engine.run("Who won Lakers vs Heat?");
    log.push("answered");
    assert.match(answer, /138-117/, "retain keeps a flagged draft");
    assert.deepEqual(log, ["check_start", "check_end", "answered"]);
  });
});
