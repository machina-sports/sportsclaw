/**
 * Watch and slip decisions on Google's Gemini Decisions API
 * (SPORTSCLAW_WATCH_DECISION_PROVIDER / SPORTSCLAW_SLIP_DECISION_PROVIDER =
 * "gemini"). Same contracts, gates and policy as Jev; only the wire and the
 * pinned model differ. Every call goes through an injected transport.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";
import { runWatchDecision, WATCH_DECISION_CONTRACT } from "../dist/watch-decision.js";
import { runSlipDecision } from "../dist/slip-decision.js";

/** Gemini-shaped answers: `pick(question)` names the option for each question. */
function gemini(pick) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const answers = {};
    for (const [id, question] of Object.entries(body.questions)) {
      const chosen = pick(question);
      const labels = Object.keys(question.criteria);
      answers[id] = {
        type: "choice",
        choice: chosen,
        confidence: 0.95,
        probabilities: Object.fromEntries(labels.map((label) => [label, label === chosen ? 0.95 : 0.05 / (labels.length - 1)])),
      };
    }
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 200, total_output_tokens: 0 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, transport };
}

const WATCH_ENV = {
  SPORTSCLAW_WATCH_JEV_ENABLED: "true",
  SPORTSCLAW_WATCH_JEV_DATA_POLICY: "cloud_allowed",
  SPORTSCLAW_WATCH_DECISION_PROVIDER: "gemini",
  GEMINI_API_KEY: "synthetic-gemini-test-key",
};

describe("watch decisions on Gemini", () => {
  it("asks Gemini Decisions with its own pinned model and keeps the watch contract", async () => {
    const { calls, transport } = gemini(() => "follow");
    const result = await runWatchDecision(
      { contract: WATCH_DECISION_CONTRACT, stage: "intent", text: "Acompanha o jogo do Flamengo pra mim", locale: "pt" },
      { env: WATCH_ENV, nativeOnly: false, timeoutMs: 8000, transport },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.equal(calls[0].body.model, "gemini-decision-1");
    assert.equal(result.ok, true);
    assert.equal(result.intent, "follow");
    assert.equal(result.model, "gemini-decision-1");
  });

  it("refuses an unknown provider without sending anything", async () => {
    const result = await runWatchDecision(
      { contract: WATCH_DECISION_CONTRACT, stage: "intent", text: "follow the Lakers game", locale: "en" },
      { env: { ...WATCH_ENV, SPORTSCLAW_WATCH_DECISION_PROVIDER: "openai" }, nativeOnly: false, timeoutMs: 8000,
        transport: async () => assert.fail("no request may be sent") },
    );
    assert.deepEqual(result, { contract: WATCH_DECISION_CONTRACT, ok: false, reasonCode: "disabled" });
  });

  it("still needs the enable and consent gates", async () => {
    const result = await runWatchDecision(
      { contract: WATCH_DECISION_CONTRACT, stage: "intent", text: "follow the Lakers game", locale: "en" },
      { env: { ...WATCH_ENV, SPORTSCLAW_WATCH_JEV_DATA_POLICY: "local_only" }, nativeOnly: false, timeoutMs: 8000,
        transport: async () => assert.fail("no request may be sent") },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reasonCode, "disabled");
  });
});

describe("slip decisions on Gemini", () => {
  const LEG = {
    event: "Chelsea vs Arsenal", market: "Match result", selection: "Chelsea", period: null, line: null,
    quotedOdds: null, source: "user_text", unresolved: [],
  };
  const proposal = { contract: "slip-change-v1", action: "create", baseRevisionId: null, targetLegIds: [], legs: [LEG], unresolved: [] };
  const env = {
    SPORTSCLAW_SLIP_ENABLED: "true",
    SPORTSCLAW_SLIP_JEV_DATA_POLICY: "cloud_allowed",
    SPORTSCLAW_SLIP_DECISION_PROVIDER: "gemini",
    GEMINI_API_KEY: "synthetic-gemini-test-key",
  };

  it("selects the proposed change through Gemini Decisions", async () => {
    const { calls, transport } = gemini(() => "create");
    const result = await runSlipDecision(
      { contract: "slip-decision-v1", text: "Start a slip with Chelsea to beat Arsenal", proposal, context: null },
      { env, transport },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.equal(calls[0].body.model, "gemini-decision-1");
    assert.equal(result.ok, true);
    assert.equal(result.decision.status, "selected");
    assert.equal(result.decision.model, "gemini-decision-1");
  });

  it("refuses an unknown provider without sending anything", async () => {
    const result = await runSlipDecision(
      { contract: "slip-decision-v1", text: "Start a slip with Chelsea to beat Arsenal", proposal, context: null },
      { env: { ...env, SPORTSCLAW_SLIP_DECISION_PROVIDER: "anthropic" }, transport: async () => assert.fail("no request may be sent") },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reasonCode, "disabled");
  });
});
