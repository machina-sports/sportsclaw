/**
 * The evidence verifier on Google's Gemini Decisions API
 * (SPORTSCLAW_EVIDENCE_VERIFIER=gemini), through the engine path the Jev
 * provider uses (test/jev-evidence-verifier.test.mjs). Same questions, state,
 * aggregation and correction; the wire, the model and the default confidence
 * threshold differ. Every call goes through an injected transport.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MockLanguageModelV3 } from "ai/test";

import { sportsclawEngine } from "../dist/engine.js";
import { CHOICE_OPTIONS, EVIDENCE_CRITERIA, resolveEvidenceVerifierSettings } from "../dist/evidence-verifier.js";
import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";

const input = {
  userPrompt: "Research up to three distinct leads",
  draft: "Low scores prove tactical containment.",
  toolOutputs: [{ toolName: "mcp__pod__search_documents", output: "Two recorded games finished 0-0." }],
  callerSystemPrompt: "Keep coverage gaps explicit.",
};

function geminiBody(per = {}) {
  const answers = {};
  for (const key of EVIDENCE_CRITERIA) {
    const { choice, confidence } = per[key] ?? per["*"] ?? { choice: "supported", confidence: 0.95 };
    const rest = (1 - confidence) / (CHOICE_OPTIONS.length - 1);
    answers[key] = {
      type: "choice", choice, confidence,
      probabilities: Object.fromEntries(CHOICE_OPTIONS.map((option) => [option, option === choice ? confidence : rest])),
    };
  }
  return { answers, usage: { total_input_tokens: 400, total_output_tokens: 0 } };
}

function recorder(handler) {
  const calls = [];
  return {
    calls,
    transport: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(handler(calls.length)), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
}

function engineWith(verifier, replies = []) {
  const model = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: replies.shift() ?? '{"isValid":true,"discrepancies":[]}' }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      warnings: [],
    }),
  });
  const engine = Object.create(sportsclawEngine.prototype);
  engine.mainModel = model;
  engine.config = { verbose: false, evidenceVerifier: verifier };
  return { engine, model };
}

const optIn = (transport) => ({
  provider: "gemini",
  dataPolicy: "cloud_allowed",
  publicToolNames: ["mcp__pod__search_documents"],
  transport,
  env: { GEMINI_API_KEY: "synthetic-gemini-test-key" },
});

describe("Gemini evidence verifier settings", () => {
  it("has its own model and confidence defaults and needs cloud consent", () => {
    const settings = resolveEvidenceVerifierSettings({ provider: "gemini", env: {} });
    assert.equal(settings.model, "gemini-decision-1");
    assert.equal(settings.confidenceThreshold, 0.7);
    assert.equal(settings.enabled, false);
    assert.equal(settings.reasonCode, "local_only");
    assert.equal(resolveEvidenceVerifierSettings({ provider: "gemini", dataPolicy: "cloud_allowed", env: {} }).enabled, true);
    assert.ok(resolveEvidenceVerifierSettings({ provider: "gemini", model: "jev-1.13.0", env: {} }).diagnostics.includes("invalid_model"));
  });

  it("keeps Jev's defaults unchanged", () => {
    const settings = resolveEvidenceVerifierSettings({ provider: "jev", env: {} });
    assert.equal(settings.confidenceThreshold, 0.9);
    assert.match(settings.model, /^jev-/);
  });
});

describe("Gemini evidence verifier in the engine", () => {
  it("verifies a supported draft with one Gemini Decisions call and no generative check", async () => {
    const { calls, transport } = recorder(() => geminiBody({ "*": { choice: "supported", confidence: 0.8 } }));
    const { engine, model } = engineWith(optIn(transport));
    assert.equal(await engine.validateResponseEvidence(input), input.draft);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.equal(calls[0].body.model, "gemini-decision-1");
    assert.equal(model.doGenerateCalls.length, 0);
    const [receipt] = engine.evidenceReceipts;
    assert.equal(receipt.provider, "gemini");
    assert.equal(receipt.status, "supported");
  });

  it("corrects and rechecks a contradiction, as with Jev", async () => {
    const { calls, transport } = recorder((n) =>
      n === 1 ? geminiBody({ factual_support: { choice: "contradicted", confidence: 0.85 } }) : geminiBody()
    );
    const { engine, model } = engineWith(optIn(transport), ["Two recorded games finished 0-0."]);
    assert.equal(await engine.validateResponseEvidence(input), "Two recorded games finished 0-0.");
    assert.equal(model.doGenerateCalls.length, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(engine.evidenceReceipts.map((r) => [r.provider, r.status, r.recheck]),
      [["gemini", "contradicted", false], ["gemini", "supported", true]]);
  });

  it("records a blocked receipt and sends nothing without cloud consent", async () => {
    const { engine } = engineWith({ ...optIn(async () => assert.fail("no request may be sent")), dataPolicy: "local_only" });
    const out = await engine.validateResponseEvidence(input);
    assert.notEqual(out, undefined);
    const [receipt] = engine.evidenceReceipts;
    assert.equal(receipt.provider, "gemini");
    assert.equal(receipt.status, "blocked");
  });
});
