import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { headlinePrompt, renderAlert } from "../dist/game-alerts.js";

const sub = { userId: "u1", platform: "telegram", chatId: "1", sport: "nba", team: "Spurs", createdAt: "2026-12-01T00:00:00.000Z" };
const event = (type, state) => ({
  type, gameId: "g1", sport: "nba", scoreSignature: "x", timestamp: "2026-12-01T00:00:00.000Z",
  state: { gameId: "g1", sport: "nba", home: "Spurs", away: "Grizzlies", status: "in_progress", ...state },
});

describe("alert copy in the shape of a push notification", () => {
  it("leads a score change with who is up and by how much, then the score and status", () => {
    assert.equal(renderAlert(event("score_change", { homeScore: 84, awayScore: 65, leader: "home", detail: "3Q 4:12" }), sub),
      "Spurs Up 19 📣 (Spurs 84 - 65 Grizzlies, 3Q 4:12)");
  });

  it("names a tie, a lead change, the start and the winner", () => {
    assert.equal(renderAlert(event("score_change", { homeScore: 80, awayScore: 80, leader: "tie" }), sub), "All Square 📣 (Spurs 80 - 80 Grizzlies)");
    assert.equal(renderAlert(event("lead_change", { homeScore: 60, awayScore: 62, leader: "away" }), sub), "Grizzlies Take the Lead 🔄 (Spurs 60 - 62 Grizzlies)");
    assert.equal(renderAlert(event("game_start", { homeScore: 0, awayScore: 0, leader: "tie" }), sub), "Game On 🟢 (Spurs 0 - 0 Grizzlies)");
    assert.equal(renderAlert(event("final", { homeScore: 109, awayScore: 91, leader: "home", status: "final", detail: "Final" }), sub),
      "Spurs Win ✅ (FINAL: Spurs 109 - 91 Grizzlies)");
  });

  it("asks the engine for a push-shaped alert from the given facts only", () => {
    const prompt = headlinePrompt(event("final", { homeScore: 109, awayScore: 91, leader: "home", status: "final" }), sub);
    assert.match(prompt, /headline of 2 to 6 words/);
    assert.match(prompt, /Use only the facts above/);
    assert.doesNotMatch(prompt, /from memory/);
  });
});

describe("voice examples never carry real results", async () => {
  const { EXAMPLES, VOICE } = await import("../dist/prompts/sections.js");
  it("marks examples as made up and keeps real recent scores out", () => {
    assert.match(EXAMPLES, /made up: never reuse them/);
    for (const real of ["109-91", "91 - 109", "120-119", "47 pontos", "Wembanyama", "Curry"]) {
      assert.ok(!EXAMPLES.includes(real) && !VOICE.includes(real), real);
    }
  });
});
