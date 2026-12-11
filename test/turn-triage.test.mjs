/**
 * Shadow turn triage (src/turn-triage.ts): one decision call per turn, logged
 * next to the current heuristics and never awaited by the engine. Every call
 * goes through an injected transport.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";
import { createTurnTriage, quickLaneThinkingBudget, turnTriageMode, TURN_TRIAGE_QUESTIONS } from "../dist/turn-triage.js";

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
  it("starts triage beside routing, reads it only before the answer pass, and logs no prompt text", () => {
    const source = readFileSync(new URL("../dist/engine.js", import.meta.url), "utf8");
    assert.match(source, /triagePending = this\.turnTriage\(sanitizedPrompt, recentUserMessages\)\.catch/);
    assert.match(source, /void triagePending\.then/);
    assert.match(source, /await quickLaneThinkingBudget\(this\.turnTriageMode, triagePending/);
    assert.doesNotMatch(source, /turn_triage \$\{JSON\.stringify\(\{[^}]*sanitizedPrompt/);
  });
});

describe("quick lane (SPORTSCLAW_TURN_TRIAGE=lanes)", () => {
  const triage = (answers) => Promise.resolve({
    provider: "gemini", latencyMs: 120,
    answers: { depends_on_history: 0.1, needs_clarification: 0.1, betting: 0.1, live_game: 0.1, wants_visual: 0.1, product_help: 0.1, quick_lookup: 0.1, touches_slip: 0.1, ...answers },
  });

  it("is a mode of its own and still builds the triage", () => {
    assert.equal(turnTriageMode({ SPORTSCLAW_TURN_TRIAGE: "lanes" }), "lanes");
    assert.equal(turnTriageMode({ SPORTSCLAW_TURN_TRIAGE: "gate" }), "off");
    assert.equal(typeof createTurnTriage({ ...ENV, SPORTSCLAW_TURN_TRIAGE: "lanes" }), "function");
  });

  it("asks the quick lookup question", () => {
    assert.ok(TURN_TRIAGE_QUESTIONS.quick_lookup);
  });

  it("thinks less only for a confident quick lookup in lanes mode", async () => {
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.95 }), 8192, {}), 1024);
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.95 }), 8192, { SPORTSCLAW_QUICK_THINKING_BUDGET: "0" }), 0);
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.95 }), 512, {}), 512);
    assert.equal(await quickLaneThinkingBudget("shadow", triage({ quick_lookup: 0.95 }), 8192, {}), 8192);
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.6 }), 8192, {}), 8192);
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.95, betting: 0.9 }), 8192, {}), 8192);
    assert.equal(await quickLaneThinkingBudget("lanes", triage({ quick_lookup: 0.95, wants_visual: 0.9 }), 8192, {}), 8192);
  });

  it("keeps the configured budget when triage is missing, failed or late", async () => {
    assert.equal(await quickLaneThinkingBudget("lanes", undefined, 8192, {}), 8192);
    assert.equal(await quickLaneThinkingBudget("lanes", Promise.resolve(undefined), 8192, {}), 8192);
    assert.equal(await quickLaneThinkingBudget("lanes", Promise.reject(new Error("x")), 8192, {}), 8192);
    const slow = new Promise((resolve) => setTimeout(() => resolve({ answers: { quick_lookup: 1 } }), 200));
    assert.equal(await quickLaneThinkingBudget("lanes", slow, 8192, {}, 20), 8192);
  });
});

describe("new-question note", async () => {
  const { newQuestionNote, NEW_QUESTION_NOTE } = await import("../dist/turn-triage.js");
  const triage = (depends) => Promise.resolve({ provider: "jev", latencyMs: 1, answers: { depends_on_history: depends } });

  it("adds the note when a turn with history does not depend on it", async () => {
    assert.equal(await newQuestionNote("lanes", triage(0.04), true), NEW_QUESTION_NOTE);
  });

  it("leaves real follow-ups, first turns, other modes and missing triage alone", async () => {
    assert.equal(await newQuestionNote("lanes", triage(0.9), true), undefined);
    assert.equal(await newQuestionNote("lanes", triage(0.04), false), undefined);
    assert.equal(await newQuestionNote("shadow", triage(0.04), true), undefined);
    assert.equal(await newQuestionNote("lanes", undefined, true), undefined);
    assert.equal(await newQuestionNote("lanes", Promise.reject(new Error("x")), true), undefined);
  });

  it("does not wait past its bound for a slow triage", async () => {
    const slow = new Promise((resolve) => setTimeout(() => resolve({ answers: { depends_on_history: 0 } }), 200));
    assert.equal(await newQuestionNote("lanes", slow, true, 10), undefined);
  });

  it("tells the model to keep the current message's language and not narrow the topic", () => {
    assert.match(NEW_QUESTION_NOTE, /language of the current message/);
    assert.match(NEW_QUESTION_NOTE, /all sports/);
  });
});
