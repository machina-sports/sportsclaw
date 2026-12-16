import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MockLanguageModelV3 } from "ai/test";

import { routePromptToSkills } from "../dist/router.js";
import { DEFAULT_TOKEN_BUDGETS } from "../dist/types.js";

// The router LLM returns non-JSON, so selection falls through to the
// deterministic path where inferHelperSkills decides the helper skills.
function makeMockModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: "NOT_JSON" }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 10 },
        outputTokens: { total: 5 },
        totalTokens: { total: 15 },
        reasoningTokens: { total: undefined },
      },
      warnings: [],
    }),
  });
}

async function selected(prompt) {
  const result = await routePromptToSkills({
    prompt,
    installedSkills: ["nba", "betting", "markets", "kalshi", "polymarket"],
    toolSpecs: [],
    memoryBlock: "",
    model: makeMockModel(),
    modelId: "mock-model",
    provider: "anthropic",
    config: {
      routingMode: "soft_lock",
      routingMaxSkills: 2,
      routingAllowSpillover: 1,
      thinkingBudget: 0,
      tokenBudgets: DEFAULT_TOKEN_BUDGETS,
    },
  });
  return result.decision.selectedSkills;
}

describe("arbitrage, EV and smart-money prompts route to markets", () => {
  for (const prompt of [
    "any arbitrage on the lakers game tonight?",
    "show me +EV plays for tonight",
    "where is the smart money on the celtics",
    "whale activity on the nba finals",
    "tem arbitragem no jogo do lakers?",
  ]) {
    it(`activates markets, kalshi and polymarket: ${prompt}`, async () => {
      const skills = await selected(prompt);
      for (const skill of ["markets", "kalshi", "polymarket"]) {
        assert.ok(skills.includes(skill), `expected ${skill} in ${skills.join(", ")}`);
      }
    });
  }

  for (const prompt of [
    "who has the edge tonight, lakers or celtics?",
    "what does ev mean in hockey stats",
    "nba arbitration hearing update",
  ]) {
    it(`does not activate markets: ${prompt}`, async () => {
      const skills = await selected(prompt);
      assert.ok(!skills.includes("markets"), `unexpected markets in ${skills.join(", ")}`);
    });
  }
});
