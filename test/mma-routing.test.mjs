// UFC questions route to the mma skill, even when the router's own call fails.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MockLanguageModelV3 } from "ai/test";

import { routePromptToSkills } from "../dist/router.js";
import { DEFAULT_SPORT_SKILLS, SKILL_DESCRIPTIONS } from "../dist/schema.js";
import { DEFAULT_TOKEN_BUDGETS } from "../dist/types.js";

const notJson = new MockLanguageModelV3({
  doGenerate: async () => ({
    content: [{ type: "text", text: "NOT_JSON" }],
    finishReason: { unified: "stop", raw: undefined },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 }, totalTokens: { total: 2 }, reasoningTokens: { total: undefined } },
    warnings: [],
  }),
});

describe("mma skill", () => {
  it("is a default sport with a description", () => {
    assert.ok(DEFAULT_SPORT_SKILLS.includes("mma"));
    assert.match(SKILL_DESCRIPTIONS.mma, /UFC/);
  });

  it("UFC and MMA questions select it", async () => {
    for (const prompt of [
      "Who won the main event of the most recent UFC card?",
      "Which mixed martial arts fighter landed the most significant strikes in 2025?",
    ]) {
      const result = await routePromptToSkills({
        prompt,
        installedSkills: ["mma", "football", "nba", "tennis", "f1"],
        toolSpecs: [],
        model: notJson,
        modelId: "mock",
        provider: "anthropic",
        config: { routingMode: "soft_lock", routingMaxSkills: 2, routingAllowSpillover: 1, thinkingBudget: 0, tokenBudgets: DEFAULT_TOKEN_BUDGETS },
      });
      assert.ok(result.decision.selectedSkills.includes("mma"), `${prompt} -> ${result.decision.selectedSkills}`);
    }
  });
});
