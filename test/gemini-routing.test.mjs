/**
 * Opt-in skill routing on Google's Gemini Decisions API, through
 * `routePromptToSkills` as the engine reaches it. Same router, policy and
 * outcomes as the Jev provider (test/jev-routing.test.mjs); only the wire and
 * the model name differ. Every test injects a transport and an env: no live
 * call, no real credential.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MockLanguageModelV3 } from "ai/test";

import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";
import { routePromptToSkills } from "../dist/router.js";
import { resolveSkillRoutingSettings } from "../dist/routing/skill-routing.js";
import { DEFAULT_TOKEN_BUDGETS } from "../dist/types.js";

function generativeModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => assert.fail("the generative router must not be called"),
  });
}

/** A generative router that answers with these skills. */
function answeringModel(skills) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify({ selected_skills: skills, mode: "focused", confidence: 0.9, reason: "mock" }) }],
      finishReason: { unified: "stop", raw: undefined },
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 }, totalTokens: { total: 2 }, reasoningTokens: { total: undefined } },
      warnings: [],
    }),
  });
}

/** Gemini-shaped answers by skill index: `required` lists the candidates to mark required. */
function geminiTransport(required, disposition = "select") {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const answers = {};
    for (const [id, question] of Object.entries(body.questions)) {
      const chosen = id === "disposition" ? disposition : required.includes(Number(id.slice(1))) ? "required" : "not_required";
      const labels = Object.keys(question.criteria);
      answers[id] = {
        type: "choice",
        choice: chosen,
        confidence: 0.97,
        probabilities: Object.fromEntries(labels.map((label) => [label, label === chosen ? 0.97 : 0.03 / (labels.length - 1)])),
      };
    }
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 300, total_output_tokens: 0 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, transport };
}

async function route(prompt, installedSkills, routing, model = generativeModel()) {
  return routePromptToSkills({
    prompt,
    installedSkills,
    toolSpecs: [],
    model,
    modelId: "mock",
    provider: "google",
    config: { routingMode: "soft_lock", routingMaxSkills: 2, routingAllowSpillover: 1, thinkingBudget: 0, tokenBudgets: DEFAULT_TOKEN_BUDGETS, routing },
  });
}

describe("Gemini decision routing", () => {
  it("opts in from the environment with its own default model", () => {
    const settings = resolveSkillRoutingSettings({
      env: { SPORTSCLAW_ROUTING_PROVIDER: "gemini", SPORTSCLAW_ROUTING_DATA_POLICY: "cloud_allowed" },
    });
    assert.equal(settings.provider, "gemini");
    assert.equal(settings.model, "gemini-decision-1");
    assert.deepEqual(settings.diagnostics, []);
  });

  it("refuses a Jev model name for the Gemini provider", () => {
    const settings = resolveSkillRoutingSettings({ provider: "gemini", model: "jev-1.13.0", env: {} });
    assert.ok(settings.diagnostics.includes("invalid_model"));
  });

  it("asks Gemini Decisions instead of the generative router and reports it as the source", async () => {
    const { calls, transport } = geminiTransport([1]);
    const result = await route("How did the Celtics do last night?", ["nfl", "nba", "mlb"], {
      provider: "gemini", dataPolicy: "cloud_allowed", env: { GEMINI_API_KEY: "test-key" }, transport,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.equal(calls[0].body.model, "gemini-decision-1");
    assert.deepEqual(result.decision.selectedSkills, ["nba"]);
    assert.equal(result.meta.routing.source, "gemini");
    assert.match(result.decision.reason, /^Gemini routing: [a-z_]+$/);
    assert.equal(result.meta.routing.status, "selected");
    assert.equal(result.meta.llmAttempted, false);
  });

  it("falls through to the generative router when Gemini selects nothing", async () => {
    const { calls, transport } = geminiTransport([], "no_tools");
    const model = answeringModel(["nba"]);
    const result = await route("Which team had the best record in one-score games?", ["nfl", "nba", "football"], {
      provider: "gemini", dataPolicy: "cloud_allowed", env: { GEMINI_API_KEY: "test-key" }, transport,
    }, model);
    assert.equal(calls.length, 1, "one decision request first");
    assert.equal(model.doGenerateCalls.length, 1, "then the generative router");
    assert.deepEqual(result.decision.selectedSkills, ["nba"]);
    assert.equal(result.meta.llmAttempted, true);
  });

  it("keeps an uncovered sport empty when both routers select nothing", async () => {
    const { transport } = geminiTransport([], "no_tools");
    const result = await route("Who won the most recent UFC main event?", ["nfl", "nba", "football"], {
      provider: "gemini", dataPolicy: "cloud_allowed", env: { GEMINI_API_KEY: "test-key" }, transport,
    }, answeringModel([]));
    assert.deepEqual(result.decision.selectedSkills, []);
  });

  it("falls through when Gemini selects only a helper skill and no sport", async () => {
    // Candidates follow installedSkills order: index 2 is polymarket.
    const { transport } = geminiTransport([2]);
    const model = answeringModel(["nhl"]);
    const result = await route("What is Polymarket's price for the 2026 Stanley Cup champion?", ["nba", "nhl", "polymarket"], {
      provider: "gemini", dataPolicy: "cloud_allowed", env: { GEMINI_API_KEY: "test-key" }, transport,
    }, model);
    assert.equal(model.doGenerateCalls.length, 1);
    assert.ok(result.decision.selectedSkills.includes("nhl"), `${result.decision.selectedSkills}`);
  });

  it("sends nothing and reads no credential without cloud consent", async () => {
    const env = Object.defineProperty({}, "GEMINI_API_KEY", {
      get() {
        assert.fail("credential must not be read without cloud consent");
      },
    });
    const model = answeringModel(["nba"]);
    const result = await route("How did the Celtics do last night?", ["nfl", "nba"], {
      provider: "gemini", env, transport: async () => assert.fail("no request may be sent"),
    }, model);
    // The decision is unavailable, so the generative router (the main model) routes.
    assert.equal(model.doGenerateCalls.length, 1);
    assert.deepEqual(result.decision.selectedSkills, ["nba"]);
  });
});

describe("skill candidates say what each skill covers", () => {
  it("tells a decision model that football is soccer and nfl is American football", async () => {
    const { buildSkillCandidates } = await import("../dist/routing/skill-routing.js");
    const byId = Object.fromEntries(buildSkillCandidates(["football", "nfl", "cfb", "custom"], []).map((c) => [c.id, c.description]));
    assert.match(byId.football, /soccer/);
    assert.match(byId.nfl, /American football/);
    assert.match(byId.cfb, /college football/);
    assert.equal(byId.custom, 'Sports data skill "custom". No operation names published.');
  });
});

describe("recalled facts count as missing data", () => {
  it("tells Gemini, and only Gemini, that recallable facts are still missing data", async () => {
    const { CapabilityRouter } = await import("../dist/routing/capability-router.js");
    const candidates = [{ id: "nba", description: "NBA" }, { id: "nfl", description: "NFL" }];
    const sent = {};
    for (const [provider, env] of [["gemini", { GEMINI_API_KEY: "k" }], ["jev", { TYPESAFE_API_KEY: "k" }]]) {
      const router = new CapabilityRouter({
        provider, dataPolicy: "cloud_allowed", scope: "external_inputs", env,
        transport: async (url, init) => {
          sent[provider] = JSON.parse(init.body);
          return new Response("{}", { status: 500 });
        },
      });
      await router.route({ prompt: "Who won the 2026 FIFA World Cup?", candidates });
    }
    const instructions = (body) => JSON.stringify(body.questions.disposition.instructions);
    assert.match(instructions(sent.gemini), /even when they might be recalled from memory/);
    assert.doesNotMatch(instructions(sent.jev), /recalled from memory/);
  });
});
