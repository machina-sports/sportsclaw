/**
 * Shadow turn triage (src/turn-triage.ts): one decision call per turn, logged
 * next to the current heuristics and never awaited by the engine. Every call
 * goes through an injected transport.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";
import { createTurnTriage, TURN_TRIAGE_QUESTIONS } from "../dist/turn-triage.js";

const ENV = {
  SPORTSCLAW_TURN_TRIAGE: "shadow",
  SPORTSCLAW_TURN_TRIAGE_DATA_POLICY: "cloud_allowed",
  GEMINI_API_KEY: "synthetic-gemini-test-key",
};

function answering(probabilities) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [
      id, { type: "noul", noul: probabilities[id] ?? 0.1, confidence: 0.9 },
    ]));
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 300, total_output_tokens: 0 } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  return { calls, transport };
}

describe("createTurnTriage", () => {
  it("is off unless shadow mode and cloud consent are both set", () => {
    assert.equal(createTurnTriage({}), undefined);
    assert.equal(createTurnTriage({ SPORTSCLAW_TURN_TRIAGE: "shadow" }), undefined);
    assert.equal(createTurnTriage({ ...ENV, SPORTSCLAW_TURN_TRIAGE: "gate" }), undefined);
    assert.equal(createTurnTriage({ ...ENV, SPORTSCLAW_TURN_TRIAGE_PROVIDER: "openai" }), undefined);
  });

  it("asks every triage question in one Gemini Decisions call with at most three earlier user messages", async () => {
    const { calls, transport } = answering({ depends_on_history: 0.92, betting: 0.05 });
    const triage = await createTurnTriage(ENV, { transport })("Who scored for them?", ["a", "b", "c", "How did Arsenal do?"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.deepEqual(Object.keys(calls[0].body.questions).sort(), Object.keys(TURN_TRIAGE_QUESTIONS).sort());
    const state = JSON.parse(calls[0].body.input);
    assert.equal(state.currentMessage, "Who scored for them?");
    assert.deepEqual(state.recentContext, ["b", "c", "How did Arsenal do?"]);
    assert.equal(triage.provider, "gemini");
    assert.equal(triage.answers.depends_on_history, 0.92);
    assert.equal(triage.answers.betting, 0.05);
  });

  it("returns undefined, never throws, when the provider fails", async () => {
    const triage = await createTurnTriage(ENV, { transport: async () => new Response("{}", { status: 503 }) })("odds?", []);
    assert.equal(triage, undefined);
  });
});

describe("engine wiring", () => {
  it("starts triage without awaiting it and logs no prompt text", () => {
    const source = readFileSync(new URL("../dist/engine.js", import.meta.url), "utf8");
    assert.match(source, /void this\.turnTriage\(sanitizedPrompt, recentUserMessages\)\.then/);
    assert.doesNotMatch(source, /turn_triage \$\{JSON\.stringify\(\{[^}]*sanitizedPrompt/);
  });
});
