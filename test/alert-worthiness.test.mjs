/**
 * Alert worthiness (src/alert-worthiness.ts) and its use in GameAlertService.
 * Every decision goes through an injected transport; no network, no credential.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAlertJudge } from "../dist/alert-worthiness.js";
import { GameAlertService } from "../dist/game-alerts.js";
import { normalizeScoreboard } from "../dist/game-events.js";
import { GameSubscriptionStore } from "../dist/game-subscriptions.js";
import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";

const ENV = {
  SPORTSCLAW_ALERT_DECISION: "gate",
  SPORTSCLAW_ALERT_DECISION_DATA_POLICY: "cloud_allowed",
  GEMINI_API_KEY: "synthetic-gemini-test-key",
};

/** A Gemini-shaped Score answer at `level` (0–4). */
function scoring(level) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    // A distribution whose weighted mean is `level`, as the client checks.
    const low = Math.floor(level), high = Math.min(4, low + 1), upper = level - low;
    const probabilities = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
    probabilities[low] += 1 - upper;
    probabilities[high] += upper;
    const legend = Object.fromEntries(body.questions.worthiness.criteria.map((text, i) => [i, text]));
    return new Response(JSON.stringify({
      answers: { worthiness: { type: "score", score: level, confidence: 0.9, legend, probabilities } },
      usage: { total_input_tokens: 120, total_output_tokens: 0 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, transport };
}

const event = (type, detail = "Q4 0:41") => ({
  type, gameId: "g1", sport: "nba",
  state: { gameId: "g1", sport: "nba", home: "Lakers", away: "Celtics", homeScore: 101, awayScore: 100, status: "in_progress", leader: "home", detail },
  scoreSignature: "101-100", timestamp: "2026-11-29T03:00:00.000Z",
});

describe("createAlertJudge", () => {
  it("is off unless a mode is set", () => {
    assert.equal(createAlertJudge({}), undefined);
    assert.equal(createAlertJudge({ SPORTSCLAW_ALERT_DECISION: "on" }), undefined);
    assert.equal(createAlertJudge({ ...ENV, SPORTSCLAW_ALERT_DECISION_PROVIDER: "openai" }), undefined);
  });

  it("asks Gemini Decisions about public game data only and holds a low-level event in gate mode", async () => {
    const { calls, transport } = scoring(0.4);
    const judgement = await createAlertJudge(ENV, { transport })(event("score_change", "Q1 10:12"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.deepEqual(JSON.parse(calls[0].body.input), {
      sport: "nba", event: "score_change", home: "Lakers", away: "Celtics", homeScore: 101, awayScore: 100, statusDetail: "Q1 10:12",
    });
    assert.deepEqual(judgement, { mode: "gate", level: 0.4, deliver: false, reason: "judged" });
  });

  it("delivers a high-level event in gate mode and everything in shadow mode", async () => {
    assert.equal((await createAlertJudge(ENV, { transport: scoring(3.2).transport })(event("lead_change"))).deliver, true);
    const shadow = await createAlertJudge({ ...ENV, SPORTSCLAW_ALERT_DECISION: "shadow" }, { transport: scoring(0.1).transport })(event("score_change"));
    assert.deepEqual(shadow, { mode: "shadow", level: 0.1, deliver: true, reason: "judged" });
  });

  it("fails open without consent or with a failed provider, sending nothing without consent", async () => {
    const noConsent = await createAlertJudge({ ...ENV, SPORTSCLAW_ALERT_DECISION_DATA_POLICY: "local_only" }, {
      transport: async () => assert.fail("no request may be sent"),
    })(event("score_change"));
    assert.deepEqual(noConsent, { mode: "gate", level: null, deliver: true, reason: "unavailable" });
    const failed = await createAlertJudge(ENV, { transport: async () => new Response("{}", { status: 500 }) })(event("score_change"));
    assert.equal(failed.deliver, true);
    assert.equal(failed.reason, "unavailable");
  });
});

describe("GameAlertService with a judge", () => {
  let dir, store, sent, judged;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "alert-worthiness-"));
    store = new GameSubscriptionStore(join(dir, "subs.json"));
    await store.add({ userId: "u1", platform: "telegram", chatId: "c1", sport: "nba", team: "Lakers" });
    sent = []; judged = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const service = (deliver) => new GameAlertService({
    store,
    deliver: async (target, text) => { sent.push(text); return true; },
    runEngine: async () => "ENGINE",
    judge: async (e) => { judged.push(e.type); return { mode: "gate", level: deliver ? 3 : 0, deliver, reason: "judged" }; },
  });

  it("holds a score event the judge declines", async () => {
    await service(false).handleEvent(event("score_change"));
    assert.deepEqual(judged, ["score_change"]);
    assert.deepEqual(sent, []);
  });

  it("never judges or holds kickoffs and finals", async () => {
    const svc = service(false);
    await svc.handleEvent({ ...event("game_start"), scoreSignature: "0-0" });
    await svc.handleEvent(event("final"));
    assert.deepEqual(judged, []);
    assert.equal(sent.length, 2);
  });
});

describe("normalizeScoreboard", () => {
  it("keeps the scoreboard's status text for the judge", () => {
    const [state] = normalizeScoreboard("nba", { events: [{
      id: "1", status: "in_progress", status_detail: "Q4 2:31",
      competitors: [
        { home_away: "home", team: { name: "Lakers" }, score: "101" },
        { home_away: "away", team: { name: "Celtics" }, score: "99" },
      ],
    }] });
    assert.equal(state.detail, "Q4 2:31");
  });
});
