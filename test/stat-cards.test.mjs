/**
 * Stat trend cards — `stat-turn-v1` on the engine's real path.
 *
 *   - the wire: exact stat-card-v1 / turn / result validation;
 *   - reading game logs: ESPN and NBA.com rows become games in date order, a
 *     league-wide log, an error and a log cut by a non-date sort are refused,
 *     ESPN's bench rows (`empty_stat_line`) are skipped, made-attempted pairs
 *     count the made part, and several stat keys are summed;
 *   - the collector: a chart needs a game log of that player read in this
 *     run; a line must be a number in the user's message or a market result;
 *   - `sportsclawEngine.run(prompt, {stat, onStatResult})` with a scripted model.
 */

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";

globalThis.AI_SDK_LOG_WARNINGS = false;

const home = mkdtempSync(join(tmpdir(), "sportsclaw-stat-"));
const ENV_KEYS = [
  "HOME", "USERPROFILE", "sportsclaw_SCHEMA_DIR", "SPORTSCLAW_SCHEMA_DIR", "SPORTSCLAW_SESSION_DIR",
  "SPORTSCLAW_MEMORY_PROVIDER", "ANTHROPIC_API_KEY", "SPORTSCLAW_AGENTS_DIR", "SPORTSCLAW_SKILLS", "sportsclaw_SKILLS",
  "SPORTSCLAW_ROUTING_PROVIDER", "SPORTSCLAW_ROUTING_DATA_POLICY", "SPORTSCLAW_ROUTING_PUBLIC_DATA_TOOLS", "SPORTSCLAW_SKILL_GUIDES_DIR",
  "SPORTSCLAW_EVIDENCE_VERIFIER", "SPORTSCLAW_EVIDENCE_DATA_POLICY", "SPORTSCLAW_EVIDENCE_PUBLIC_TOOLS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ANTHROPIC_API_KEY = "synthetic-anthropic-placeholder";

const wire = await import("../dist/stat-cards.js");
const { sportsclawEngine } = await import("../dist/engine.js");

let escapedFetches = 0;
let realFetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    escapedFetches += 1;
    throw new Error("network is forbidden in these tests");
  };
});
after(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  assert.equal(escapedFetches, 0, "no network");
});

const NONCE = "nonce_0123456789abcdef";
const TURN = Object.freeze({ contract: "stat-turn-v1", nonce: NONCE });
const READ_MS = Date.UTC(2026, 11, 10, 23, 49, 12, 345);
const READ_AT = "2026-12-10T23:49:12.345Z";
const clone = (v) => structuredClone(v);
const ok = (data) => JSON.stringify({ status: true, data, message: "ok" });

/** An ESPN game log as sports-skills returns it: oldest first, stats nested. */
function espnLog(points, over = {}) {
  return {
    player_id: "1966",
    season: 2027,
    season_type: "regular",
    games: points.map((p, i) => ({
      game_id: String(401700000 + i),
      game_date: `2026-11-${String(i + 1).padStart(2, "0")}T00:30Z`,
      team_abbreviation: "LAL",
      opponent: i % 2 ? "BOS" : "GS",
      home_away: i % 2 ? "away" : "home",
      result: "W",
      stats: { points: String(p), totalRebounds: "7", assists: "8", "threePointFieldGoalsMade-threePointFieldGoalsAttempted": "3-7" },
    })),
    count: points.length,
    ...over,
  };
}

/** An NBA.com player log: flat columns, a player_id on each row. */
const nbaLog = (pts) => ({
  provider: "nba-stats",
  season: "2026-27",
  player_or_team: "player",
  player_id: "2544",
  player: "LeBron James",
  games: pts.map((p, i) => ({ game_id: `00226000${10 + i}`, game_date: `2026-11-${String(i + 1).padStart(2, "0")}`, player_id: 2544, matchup: "LAL vs. GSW", opponent: "GSW", home_away: "home", pts: p, reb: 7, ast: 9 })),
  count: pts.length,
});

describe("stat card wire", () => {
  const game = (i, value) => ({ gameId: `g${i}`, date: `2026-11-0${i}`, opponent: "BOS", homeAway: "home", value });
  const CARD = {
    contract: "stat-card-v1", player: "LeBron James", playerId: "1966", stats: ["points"], statLabel: "Points",
    line: 24.5, lineSource: "question", games: [game(1, 20), game(2, 30), game(3, 25)], source: "espn", readAt: READ_AT,
  };
  it("accepts an exact card and refuses extra keys, bad bounds and unordered games", () => {
    assert.deepEqual(wire.parseStatCard(clone(CARD)), CARD);
    assert.equal(wire.parseStatCard({ ...CARD, extra: 1 }), null);
    assert.equal(wire.parseStatCard({ ...CARD, games: CARD.games.slice(0, 2) }), null, "too few games");
    assert.equal(wire.parseStatCard({ ...CARD, games: [...CARD.games].reverse() }), null, "oldest first");
    assert.equal(wire.parseStatCard({ ...CARD, line: 24.5, lineSource: null }), null, "a line names its source");
    assert.equal(wire.parseStatCard({ ...CARD, line: null, lineSource: "market" }), null);
    assert.equal(wire.parseStatCard({ ...CARD, source: "made-up" }), null);
    assert.equal(wire.parseStatCard({ ...CARD, player: "x\u0000" }), null);
  });
  it("binds a result to the nonce and never mixes cards with a reason", () => {
    const result = { contract: "stat-turn-v1", nonce: NONCE, cards: [CARD], reasonCode: null };
    assert.deepEqual(wire.parseStatTurnResult(clone(result), TURN), result);
    assert.equal(wire.parseStatTurnResult({ ...result, nonce: "nonce_other_00000000" }, TURN), null);
    assert.equal(wire.parseStatTurnResult({ ...result, reasonCode: "denied" }, TURN), null);
    assert.equal(wire.parseStatTurnResult({ ...result, cards: [CARD, CARD, CARD] }, TURN), null);
  });
});

describe("reading game logs", () => {
  it("reads ESPN and NBA.com logs in date order", () => {
    const espn = wire.readGameLogResult("nba_get_player_game_log", ok(espnLog([20, 30, 25])), READ_MS);
    assert.equal(espn.playerId, "1966");
    assert.equal(espn.source, "espn");
    assert.deepEqual(espn.rows.map((r) => r.date), ["2026-11-01", "2026-11-02", "2026-11-03"]);
    const nba = wire.readGameLogResult("nba_get_nbastats_game_log", ok(nbaLog([31, 22, 28])), READ_MS);
    assert.equal(nba.playerId, "2544");
    assert.equal(nba.source, "nba-stats");
    assert.deepEqual(wire.gamesFor(nba, ["pts", "reb", "ast"]).map((g) => g.value), [47, 38, 44]);
  });
  it("refuses errors, league-wide logs, other tools and logs cut by a stat sort", () => {
    assert.equal(wire.readGameLogResult("nba_get_player_game_log", JSON.stringify({ error: true, message: "x" }), READ_MS), null);
    const league = nbaLog([1, 2, 3]);
    league.games[1].player_id = 201939;
    delete league.player_id;
    assert.equal(wire.readGameLogResult("nba_get_nbastats_game_log", ok(league), READ_MS), null, "several players");
    assert.equal(wire.readGameLogResult("nba_get_team_stats", ok(espnLog([1, 2, 3])), READ_MS), null);
    assert.equal(wire.readGameLogResult("nba_get_player_game_log", ok(espnLog([1, 2, 3])), READ_MS, { sort_by: "points", limit: 3 }), null);
    assert.ok(wire.readGameLogResult("nba_get_player_game_log", ok(espnLog([1, 2, 3])), READ_MS, { sort_by: "game_date", limit: 3 }));
    assert.ok(wire.readGameLogResult("nba_get_player_game_log", ok(espnLog([1, 2, 3])), READ_MS, { sort_by: "points" }), "sorted but whole");
  });
  it("re-sorts rows sorted newest first, skips bench rows and keeps the latest twenty", () => {
    const log = espnLog(Array.from({ length: 25 }, (_, i) => i));
    log.games.reverse();
    log.games[0].empty_stat_line = true; // the newest game
    const read = wire.readGameLogResult("football_get_player_game_log", ok(log), READ_MS);
    const games = wire.gamesFor(read, ["points"]);
    assert.equal(games.length, 20);
    assert.deepEqual([games[0].value, games[19].value], [4, 23]);
  });
  it("counts the made part of a made-attempted pair, and nothing else that is not a number", () => {
    assert.equal(wire.statNumber("3-7", "threePointFieldGoalsMade-threePointFieldGoalsAttempted"), 3);
    assert.equal(wire.statNumber("3-7", "record"), null);
    assert.equal(wire.statNumber("--", "points"), null);
    assert.equal(wire.statNumber(" 27 ", "points"), 27);
  });
  it("reads numbers as a person writes them", () => {
    assert.deepEqual(wire.numbersIn("over 24.5? or 25+, PT 24,5"), ["24.5", "25", "24.5"]);
  });
});

describe("stat card collector", () => {
  const cite = (c, charts) => c.tool.execute({ charts }, { toolCallId: "t", messages: [] });
  it("charts a player whose log was read, copying every value from it", async () => {
    const c = wire.createStatCardCollector();
    c.question("Will LeBron go over 24.5 points tonight?");
    c.record("nba_get_player_game_log", ok(espnLog([20, 30, 25, 18, 27])), READ_MS, {});
    const out = JSON.parse(await cite(c, [{ player_id: "1966", player: "LeBron James", stats: ["points"], stat_label: "Points", line: 24.5 }]));
    assert.equal(out.shown.length, 1);
    const [card] = c.finish();
    assert.deepEqual(card.games.map((g) => g.value), [20, 30, 25, 18, 27]);
    assert.equal(card.line, 24.5);
    assert.equal(card.lineSource, "question");
    assert.equal(card.readAt, READ_AT);
    assert.deepEqual(wire.parseStatCard(card), card);
  });
  it("refuses a player with no log, an unknown stat and an invented line; takes a market line", async () => {
    const c = wire.createStatCardCollector();
    c.question("How has LeBron been scoring?");
    c.record("nba_get_player_game_log", ok(espnLog([20, 30, 25])), READ_MS, {});
    c.record("polymarket_search_markets", ok({ markets: [{ question: "LeBron James: Points O/U 26.5" }] }), READ_MS, {});
    const out = JSON.parse(await cite(c, [
      { player_id: "999", player: "Nobody", stats: ["points"], stat_label: "Points" },
      { player_id: "1966", player: "LeBron James", stats: ["steals"], stat_label: "Steals" },
    ]));
    assert.equal(out.refused.length, 2);
    const invented = JSON.parse(await cite(c, [{ player_id: "1966", player: "LeBron James", stats: ["points"], stat_label: "Points", line: 22.5 }]));
    assert.match(invented.refused[0].reason, /line/);
    assert.deepEqual(c.finish(), []);
    await cite(c, [{ player_id: "1966", player: "LeBron James", stats: ["points"], stat_label: "Points", line: 26.5 }]);
    assert.equal(c.finish()[0].lineSource, "market");
    c.reset();
    assert.deepEqual(c.finish(), [], "reset forgets the choice");
  });
});

// ---------------------------------------------------------------------------
// engine.run
// ---------------------------------------------------------------------------

const USAGE = { inputTokens: { total: 10 }, outputTokens: { total: 5 }, totalTokens: { total: 15 }, reasoningTokens: { total: undefined } };
const VERDICT_OK = JSON.stringify({ isValid: true, discrepancies: [] });
const FINAL = "LeBron has gone over 24.5 points in 3 of his last 5 games.";
const HISTORY = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
const REQUEST = "Is LeBron over 24.5 points tonight a good bet?";
let callSeq = 0;
const toolCall = (toolName, input) => ({ type: "tool-call", toolCallId: `call_${++callSeq}`, toolName, input: JSON.stringify(input) });
const say = (text) => ({ type: "text", text });
const generated = (content) => ({
  content,
  finishReason: { unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
  usage: USAGE,
  warnings: [],
});
function scripted(steps) {
  const chat = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      if (!options.tools || options.tools.length === 0 || /isValid/.test(JSON.stringify(options.prompt))) return generated([say(VERDICT_OK)]);
      chat.push(options);
      return generated(steps[chat.length - 1] ?? [say(FINAL)]);
    },
  });
  return { model, chat };
}
const offeredNames = (options) => (options.tools ?? []).map((t) => t.name);
function newEngine(model, config = {}) {
  const engine = new sportsclawEngine({ provider: "anthropic", model: "fake-answer-model", thinkingBudget: 0, maxTurns: 6, ...config });
  engine.mainModel = model;
  engine.registry.injectSchema({
    sport: "nba",
    tools: [{
      name: "nba_get_player_game_log", command: "get_player_game_log", description: "One player's game log",
      parameters: { type: "object", properties: { player_id: { type: "string" } } },
    }],
  });
  engine.registry.dispatchToolCall = async () => ({ content: ok(espnLog([20, 30, 25, 18, 27])), fetchedAt: READ_MS });
  return engine;
}
async function runStat(engine, extra = {}) {
  const results = [];
  const text = await engine.run(REQUEST, { historyMode: "caller", history: clone(HISTORY), stat: clone(TURN), onStatResult: (r) => results.push(clone(r)), ...extra });
  return { text, results };
}

describe("engine.run with stat", () => {
  it("validates before any model work", async () => {
    const { model } = scripted([]);
    const engine = newEngine(model);
    await assert.rejects(engine.run(REQUEST, { historyMode: "caller", history: clone(HISTORY), stat: clone(TURN) }), /onStatResult/);
    await assert.rejects(runStat(engine, { stat: { ...TURN, nonce: "x" } }), /invalid stat turn input/);
    assert.equal(model.doGenerateCalls.length, 0);
  });

  it("offers cite_stat_trend to an opted-in run and returns the chart copied from the game log", async () => {
    const { model, chat } = scripted([
      [toolCall("nba_get_player_game_log", { player_id: "1966" })],
      [toolCall("cite_stat_trend", { charts: [{ player_id: "1966", player: "LeBron James", stats: ["points"], stat_label: "Points", line: 24.5 }] })],
      [say(FINAL)],
    ]);
    const { text, results } = await runStat(newEngine(model));
    assert.ok(offeredNames(chat[0]).includes("cite_stat_trend"));
    assert.match(JSON.stringify(chat[0].prompt), /## Recent-games charts/);
    assert.equal(text, FINAL);
    assert.equal(results.length, 1);
    assert.deepEqual(wire.parseStatTurnResult(results[0], TURN), results[0]);
    assert.deepEqual(results[0].cards[0].games.map((g) => g.value), [20, 30, 25, 18, 27]);
    assert.equal(results[0].cards[0].lineSource, "question");
  });

  it("reserves one selector-only step for a chart after the last allowed read", async (t) => {
    const old = process.env.SPORTSCLAW_FOLLOWUP_TOOL_BUDGET;
    t.after(() => {
      if (old === undefined) delete process.env.SPORTSCLAW_FOLLOWUP_TOOL_BUDGET;
      else process.env.SPORTSCLAW_FOLLOWUP_TOOL_BUDGET = old;
    });
    process.env.SPORTSCLAW_FOLLOWUP_TOOL_BUDGET = "1";
    const { model, chat } = scripted([
      [toolCall("nba_get_player_game_log", { player_id: "1966" })],
      [toolCall("cite_stat_trend", { charts: [{ player_id: "1966", player: "LeBron James", stats: ["points"], stat_label: "Points", line: 24.5 }] })],
      [say(FINAL)],
    ]);
    const { text, results } = await runStat(newEngine(model));
    assert.deepEqual(offeredNames(chat[1]), ["cite_stat_trend"]);
    assert.notEqual(chat[1].toolChoice?.type, "none");
    assert.equal(chat[2].toolChoice?.type, "none");
    assert.equal(text, FINAL);
    assert.deepEqual(results[0].cards[0].games.map((g) => g.value), [20, 30, 25, 18, 27]);
  });

  it("is denied by an allowlist that omits it, and leaves a run without the envelope unchanged", async () => {
    const denied = scripted([[toolCall("nba_get_player_game_log", { player_id: "1966" })], [say(FINAL)]]);
    const { results } = await runStat(newEngine(denied.model, { toolAllowlist: ["nba_get_player_game_log"] }));
    assert.deepEqual(results, [{ contract: "stat-turn-v1", nonce: NONCE, cards: [], reasonCode: "denied" }]);
    const plain = scripted([[toolCall("nba_get_player_game_log", { player_id: "1966" })], [say(FINAL)]]);
    await newEngine(plain.model).run(REQUEST, { historyMode: "caller", history: clone(HISTORY) });
    assert.equal(offeredNames(plain.chat[0]).includes("cite_stat_trend"), false);
    assert.doesNotMatch(JSON.stringify(plain.chat[0].prompt), /## Recent-games charts/);
  });
});
