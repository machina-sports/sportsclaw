// The Recommendations section: a call is priced from the data in hand, names
// what it concedes and what would reverse it, and flags thin samples.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CORE_BEHAVIOR_SECTIONS, FORECAST_GROUNDING, RECOMMENDATIONS } from "../dist/prompts/sections.js";

describe("recommendations prompt section", () => {
  it("is part of the core prompt, right after forecast grounding", () => {
    const at = CORE_BEHAVIOR_SECTIONS.indexOf(RECOMMENDATIONS);
    assert.ok(at > 0);
    assert.equal(CORE_BEHAVIOR_SECTIONS[at - 1], FORECAST_GROUNDING);
  });

  it("asks for priced options from given numbers, the conceded risk, a reversal condition and sample flags", () => {
    assert.match(RECOMMENDATIONS, /arithmetic/);
    assert.match(RECOMMENDATIONS, /only numbers from tool results or the user's message/);
    assert.match(RECOMMENDATIONS, /risk you are accepting/);
    assert.match(RECOMMENDATIONS, /would reverse the call/);
    assert.match(RECOMMENDATIONS, /thin samples/i);
  });
});
