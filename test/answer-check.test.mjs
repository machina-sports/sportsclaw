// The completeness check behind web-search escalation.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ANSWER_CHECK_SYSTEM, answerCheckPrompt, escalationNote, parseAnswerCheck } from "../dist/answer-check.js";
import { webSearchMode } from "../dist/web-search.js";

describe("answer check", () => {
  it("reads the verdict, including JSON wrapped in prose or a code fence", () => {
    assert.deepEqual(parseAnswerCheck('{"complete": false, "reason": "says the data is unavailable"}'),
      { complete: false, reason: "says the data is unavailable" });
    assert.deepEqual(parseAnswerCheck('Sure:\n```json\n{"complete": true, "reason": "commits"}\n```'),
      { complete: true, reason: "commits" });
  });

  it("treats a missing or malformed verdict as complete, so a broken check never adds a pass", () => {
    for (const text of ["", "no json here", '{"complete": "maybe"}', "{not json}"]) {
      assert.equal(parseAnswerCheck(text).complete, true, text);
    }
  });

  it("judges completeness, not correctness, and names the shortfalls", () => {
    assert.match(ANSWER_CHECK_SYSTEM, /Judge completeness only, not correctness/);
    for (const cue of [/declines or says the data is unavailable/, /hedges between candidates/, /estimates or unverified/]) {
      assert.match(ANSWER_CHECK_SYSTEM, cue);
    }
  });

  it("clips long answers and explains the retry", () => {
    const prompt = answerCheckPrompt("Who won?", "x".repeat(10_000));
    assert.ok(prompt.length < 6_200);
    assert.match(escalationNote("no figure given"), /judged incomplete \(no figure given\).*web_search and web_fetch/s);
  });

  it("parses the escalate mode", () => {
    assert.equal(webSearchMode({ SPORTSCLAW_WEB_SEARCH: "escalate" }), "escalate");
    assert.equal(webSearchMode({ SPORTSCLAW_WEB_SEARCH: "ESCALATE " }), "escalate");
    assert.equal(webSearchMode({}), "on");
  });
});

describe("answer check on a decision model", async () => {
  const { answerCheckProvider, decideAnswerCheck, COMPLETE_THRESHOLD, ANSWER_CHECK_QUESTION } = await import("../dist/answer-check.js");
  const fake = (result) => {
    const calls = [];
    return { calls, client: { decide: async (request) => { calls.push(request); return result; } } };
  };
  const ok = (noul) => ({ ok: true, model: "gemini-decision-1", answers: { complete: { type: "noul", noul } }, receipt: {} });

  it("prefers Jev, then Gemini Decisions, then the main model, unless one is named", () => {
    assert.equal(answerCheckProvider({ TYPESAFE_API_KEY: "t", GEMINI_API_KEY: "g" }), "jev");
    assert.equal(answerCheckProvider({ GEMINI_API_KEY: "g" }), "gemini");
    assert.equal(answerCheckProvider({ GOOGLE_GENERATIVE_AI_API_KEY: "g" }), "gemini");
    assert.equal(answerCheckProvider({}), "model");
    assert.equal(answerCheckProvider({ GEMINI_API_KEY: "g", SPORTSCLAW_ANSWER_CHECK_PROVIDER: "model" }), "model");
  });

  it("sends one yes/no question with the question and answer as state", async () => {
    const { calls, client } = fake(ok(0.9));
    const out = await decideAnswerCheck("Who won?", "Arsenal won 2-1.", { provider: "gemini", client });
    assert.deepEqual(Object.keys(calls[0].questions), ["complete"]);
    assert.equal(calls[0].questions.complete, ANSWER_CHECK_QUESTION);
    assert.deepEqual(calls[0].state, { question: "Who won?", answer: "Arsenal won 2-1." });
    assert.deepEqual(out, { complete: true, reason: "", probability: 0.9 });
  });

  it("escalates below the threshold", async () => {
    const { client } = fake(ok(COMPLETE_THRESHOLD - 0.01));
    const out = await decideAnswerCheck("Who won?", "The data is unavailable.", { provider: "jev", client });
    assert.equal(out.complete, false);
    assert.match(out.reason, /does not commit/);
  });

  it("returns null when the decision model cannot answer, so the caller falls back", async () => {
    for (const result of [{ ok: false, reasonCode: "timeout", receipt: {} }, { ok: true, answers: { complete: { type: "choice" } }, receipt: {} }]) {
      const { client } = fake(result);
      assert.equal(await decideAnswerCheck("q", "a", { provider: "gemini", client }), null);
    }
    const throwing = { decide: async () => { throw new Error("boom"); } };
    assert.equal(await decideAnswerCheck("q", "a", { provider: "gemini", client: throwing }), null);
  });
});
