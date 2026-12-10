import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cacheRuleFor, withCatalogCache } from "../dist/cache/catalog-cache.js";

const counter = (result) => {
  const run = async () => { run.calls++; return result; };
  run.calls = 0;
  return run;
};
const season = { year: "2026", start_date: "a", end_date: "b" };
const body = (data) => ({ content: JSON.stringify({ status: true, data }) });
const competitions = body({ competitions: [{ id: "premier-league", current_season: season }, { id: "la-liga", current_season: season }] });
const partialCompetitions = body({ competitions: [{ id: "premier-league", current_season: season }, { id: "la-liga" }] });
const team = body({ results: [{ team: { id: "874" } }] });
const dir = () => mkdtempSync(join(tmpdir(), "catalog-"));
const age = (d, hours) => {
  const old = new Date(Date.now() - hours * 3_600_000);
  for (const f of readdirSync(d)) utimesSync(join(d, f), old, old);
};

test("competitions are fetched once, then served from disk with the time they were fetched", async () => {
  const d = dir();
  const run = counter(competitions);
  const first = await withCatalogCache("football_get_competitions", {}, run, d);
  const second = await withCatalogCache("football_get_competitions", {}, run, d);
  assert.equal(run.calls, 1);
  assert.equal(second.content, first.content);
  assert.ok(second.fetchedAt <= Date.now() && second.fetchedAt > Date.now() - 5_000);
});

test("a competitions list with a league that has no current_season is partial: never kept", async () => {
  const d = dir();
  const run = counter(partialCompetitions);
  await withCatalogCache("football_get_competitions", {}, run, d);
  await withCatalogCache("football_get_competitions", {}, run, d);
  assert.equal(run.calls, 2);
  assert.deepEqual(readdirSync(d), []);
});

test("competitions live 6 h, team searches 1 h", async () => {
  const d = dir();
  const comp = counter(competitions);
  const search = counter(team);
  await withCatalogCache("football_get_competitions", {}, comp, d);
  await withCatalogCache("football_search_team", { query: "Corinthians" }, search, d);
  age(d, 2);
  await withCatalogCache("football_get_competitions", {}, comp, d);
  await withCatalogCache("football_search_team", { query: "Corinthians" }, search, d);
  assert.equal(comp.calls, 1, "2 h old competitions are still served");
  assert.equal(search.calls, 2, "2 h old team search is fetched again");
  age(d, 7);
  await withCatalogCache("football_get_competitions", {}, comp, d);
  assert.equal(comp.calls, 2, "7 h old competitions are fetched again");
});

test("different arguments are different entries", async () => {
  const d = dir();
  const run = counter(team);
  await withCatalogCache("football_search_team", { query: "Flamengo" }, run, d);
  await withCatalogCache("football_search_team", { query: "Palmeiras" }, run, d);
  await withCatalogCache("football_search_team", { query: "Flamengo" }, run, d);
  assert.equal(run.calls, 2);
});

test("an empty team search, an error and any other tool are never kept", async () => {
  const d = dir();
  const empty = counter(body({ results: [] }));
  await withCatalogCache("football_search_team", { query: "Nobody" }, empty, d);
  await withCatalogCache("football_search_team", { query: "Nobody" }, empty, d);
  assert.equal(empty.calls, 2);
  const failing = counter({ content: "{}", isError: true });
  await withCatalogCache("football_get_competitions", {}, failing, d);
  await withCatalogCache("football_get_competitions", {}, failing, d);
  assert.equal(failing.calls, 2);
  const standings = counter(team);
  await withCatalogCache("football_get_season_standings", {}, standings, d);
  await withCatalogCache("football_get_season_standings", {}, standings, d);
  assert.equal(standings.calls, 2);
  assert.deepEqual(readdirSync(d), []);
});

test("a write removes this cache's expired files and abandoned temp files, and nothing else", async () => {
  const d = dir();
  await withCatalogCache("football_search_team", { query: "Old" }, counter(team), d);
  writeFileSync(join(d, "football_search_team-0123456789abcdef.json.999.tmp"), "{}");
  writeFileSync(join(d, "notes.txt"), "mine");
  age(d, 2);
  await withCatalogCache("football_search_team", { query: "New" }, counter(team), d);
  const left = readdirSync(d);
  assert.equal(left.length, 2, `only the new entry and notes.txt remain: ${left}`);
  assert.ok(left.includes("notes.txt"));
  assert.ok(!existsSync(join(d, "football_search_team-0123456789abcdef.json.999.tmp")));
});

const scoreboard = body({ events: [{ id: "401" }] });
const ageSeconds = (d, seconds) => {
  const old = new Date(Date.now() - seconds * 1000);
  for (const f of readdirSync(d)) utimesSync(join(d, f), old, old);
};

test("live boards (scores, schedules, odds) are shared for 60 s by default", async () => {
  const d = dir();
  const run = counter(scoreboard);
  await withCatalogCache("nba_get_scoreboard", { date: "2026-12-10" }, run, d);
  await withCatalogCache("nba_get_scoreboard", { date: "2026-12-10" }, run, d);
  assert.equal(run.calls, 1);
  ageSeconds(d, 61);
  await withCatalogCache("nba_get_scoreboard", { date: "2026-12-10" }, run, d);
  assert.equal(run.calls, 2, "a 61 s old board is fetched again");
});

test("the live rule covers schedules and market prices, not MCP tools or player stats", () => {
  for (const name of ["nba_get_team_schedule", "football_get_daily_schedule", "polymarket_get_todays_events", "kalshi_get_markets", "polymarket_get_market_prices", "betting_get_odds", "nfl_get_standings", "nba_get_game_summary"]) {
    assert.equal(cacheRuleFor(name, {})?.ttlMs, 60_000, name);
  }
  for (const name of ["nba_get_player_stats", "football_get_season_standings", "mcp__x__get_scoreboard", "nba_get_team_roster"]) {
    assert.equal(cacheRuleFor(name, {}), undefined, name);
  }
  assert.equal(cacheRuleFor("nba_get_scoreboard", { SPORTSCLAW_LIVE_CACHE_SECONDS: "0" }), undefined, "0 turns it off");
  assert.equal(cacheRuleFor("nba_get_scoreboard", { SPORTSCLAW_LIVE_CACHE_SECONDS: "20" })?.ttlMs, 20_000);
  assert.equal(cacheRuleFor("football_get_competitions", { SPORTSCLAW_LIVE_CACHE_SECONDS: "0" })?.ttlMs, 6 * 3_600_000, "catalog rules stay");
});

test("an empty or failed live board is never kept", async () => {
  const d = dir();
  const empty = counter(body([]));
  await withCatalogCache("kalshi_get_markets", {}, empty, d);
  await withCatalogCache("kalshi_get_markets", {}, empty, d);
  assert.equal(empty.calls, 2);
  const failing = counter({ content: JSON.stringify({ status: false, data: null }), isError: true });
  await withCatalogCache("nba_get_scoreboard", {}, failing, d);
  await withCatalogCache("nba_get_scoreboard", {}, failing, d);
  assert.equal(failing.calls, 2);
  assert.deepEqual(readdirSync(d), []);
});
