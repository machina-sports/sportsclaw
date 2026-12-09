// RunOptions.streamText: the real engine.run streams the main pass's answer
// text to onProgress as text_delta events, with the same tool loop and result
// as the non-streaming path. Only the model, registry and tool bodies are stubbed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const root = mkdtempSync(join(tmpdir(), "sportsclaw-text-stream-"));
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

function partsStream(parts) {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
}

function makeEngine({ failFirstStream = false } = {}) {
  let seq = 0;
  let streams = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async (call) => {
      if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
      if (!sawToolResult(call) && (call.tools ?? []).length > 0) {
        return generated([{ type: "tool-call", toolCallId: `call_${++seq}`, toolName: "nba_get_scoreboard", input: "{}" }]);
      }
      return generated([{ type: "text", text: ANSWER.join("") }]);
    },
    doStream: async (call) => {
      streams++;
      const finish = (reason) => ({ type: "finish", finishReason: { unified: reason, raw: undefined }, usage: USAGE });
      if (!sawToolResult(call) && (call.tools ?? []).length > 0) {
        return {
          stream: partsStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "p" },
            { type: "text-delta", id: "p", delta: "Checking scores." },
            { type: "text-end", id: "p" },
            { type: "tool-call", toolCallId: `call_${++seq}`, toolName: "nba_get_scoreboard", input: "{}" },
            finish("tool-calls"),
          ]),
        };
      }
      if (failFirstStream && streams === 2) {
        const err = Object.assign(new Error("upstream 503"), { statusCode: 503 });
        return {
          stream: partsStream([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "x" },
            { type: "text-delta", id: "x", delta: "half an ans" },
            { type: "error", error: err },
          ]),
        };
      }
      return {
        stream: partsStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "a" },
          ...ANSWER.map((delta) => ({ type: "text-delta", id: "a", delta })),
          { type: "text-end", id: "a" },
          finish("stop"),
        ]),
      };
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

/** Rebuilds the draft the way a consumer does: a new step replaces, text_reset clears. */
function draftOf(events) {
  let step = -1;
  let text = "";
  for (const e of events) {
    if (e.type === "text_reset") {
      step = -1;
      text = "";
    } else if (e.type === "text_delta") {
      if (e.step !== step) {
        step = e.step;
        text = "";
      }
      text += e.delta;
    }
  }
  return text;
}

describe("engine.run with streamText", () => {
  it("streams the preamble and the answer, ends with the same text as the result", async () => {
    const { engine, model } = makeEngine();
    const events = [];
    const text = await engine.run("Who won Heat at Lakers?", { ...caller, streamText: true, onProgress: (e) => events.push(e) });
    assert.equal(text, "Lakers beat the Heat 138-117.");
    const deltas = events.filter((e) => e.type === "text_delta");
    assert.ok(deltas.length >= 2, JSON.stringify(events));
    assert.equal(deltas[0].step, 0);
    assert.equal(deltas[0].delta, "Checking scores.");
    assert.equal(draftOf(events), text);
    // Text arrives after the tool ran: the preamble, then tool events, then the answer.
    const toolFinish = events.findIndex((e) => e.type === "tool_finish");
    const answerAt = events.findIndex((e) => e.type === "text_delta" && e.step === 1);
    assert.ok(toolFinish >= 0 && toolFinish < answerAt, JSON.stringify(events.map((e) => e.type)));
    assert.ok(model.doStreamCalls.length >= 2, "main pass used the streaming call");
  });

  it("without streamText nothing new is emitted and the model is not streamed", async () => {
    const { engine, model } = makeEngine();
    const events = [];
    const text = await engine.run("Who won Heat at Lakers?", { ...caller, onProgress: (e) => events.push(e) });
    assert.equal(text, "Lakers beat the Heat 138-117.");
    assert.equal(events.filter((e) => e.type === "text_delta" || e.type === "text_reset").length, 0);
    assert.equal(model.doStreamCalls.length, 0);
  });

  it("a retried pass resets the draft before streaming again", async () => {
    const { engine } = makeEngine({ failFirstStream: true });
    const events = [];
    const text = await engine.run("Who won Heat at Lakers?", { ...caller, streamText: true, onProgress: (e) => events.push(e) });
    assert.equal(text, "Lakers beat the Heat 138-117.");
    assert.ok(events.some((e) => e.type === "text_reset"), JSON.stringify(events.map((e) => e.type)));
    assert.equal(draftOf(events), text);
  });
});
