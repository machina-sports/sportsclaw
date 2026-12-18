// "Today" follows the caller's zone: --time-zone parsing and dateless daily
// scoreboard reads pinned to the caller's local day.
import assert from "node:assert/strict";
import test from "node:test";

import * as cli from "../dist/index.js";
import { localDay, withLocalScoreboardDate } from "../dist/fast-lookup.js";

const schema = { type: "object", properties: { date: { type: "string" } } };
// 11:17 PM in California on Dec 14 is already Dec 15 in UTC and on the East Coast.
const lateEvening = new Date("2026-12-15T07:17:00Z");

test("localDay uses the given zone, not UTC", () => {
  assert.equal(localDay("America/Los_Angeles", lateEvening), "2026-12-14");
  assert.equal(localDay("America/New_York", lateEvening), "2026-12-15");
  assert.equal(localDay("America/Sao_Paulo", lateEvening), "2026-12-15");
});

test("a dateless daily scoreboard read gets the caller's local day", () => {
  assert.deepEqual(withLocalScoreboardDate("nhl_get_scoreboard", schema, {}, "America/Los_Angeles", lateEvening), { date: "2026-12-14" });
  assert.deepEqual(withLocalScoreboardDate("nba_get_scoreboard", schema, {}, "America/Sao_Paulo", lateEvening), { date: "2026-12-15" });
});

test("explicit dates, week-scoped leagues, other tools and dateless schemas are unchanged", () => {
  const explicit = { date: "2026-12-20" };
  assert.equal(withLocalScoreboardDate("nhl_get_scoreboard", schema, explicit, "America/Los_Angeles", lateEvening), explicit);
  const nfl = {};
  assert.equal(withLocalScoreboardDate("nfl_get_scoreboard", schema, nfl, "America/Los_Angeles", lateEvening), nfl);
  const other = {};
  assert.equal(withLocalScoreboardDate("nhl_get_standings", schema, other, "America/Los_Angeles", lateEvening), other);
  const noDate = {};
  assert.equal(withLocalScoreboardDate("nhl_get_scoreboard", { type: "object", properties: {} }, noDate, "America/Los_Angeles", lateEvening), noDate);
});

test("a Polymarket today listing without a timezone gets the caller's zone, not UTC", () => {
  const tzSchema = { type: "object", properties: { sport: { type: "string" }, date: { type: "string" }, timezone: { type: "string" } } };
  const tool = "polymarket_get_todays_events";
  assert.deepEqual(withLocalScoreboardDate(tool, tzSchema, { sport: "nba" }, "America/Los_Angeles", lateEvening), { sport: "nba", timezone: "America/Los_Angeles" });
  assert.deepEqual(
    withLocalScoreboardDate(tool, tzSchema, { sport: "nba", date: "2026-12-14" }, "America/New_York", lateEvening),
    { sport: "nba", date: "2026-12-14", timezone: "America/New_York" },
    "an explicit date is kept and read in the caller's zone",
  );
  const explicit = { sport: "nba", timezone: "UTC" };
  assert.equal(withLocalScoreboardDate(tool, tzSchema, explicit, "America/Los_Angeles", lateEvening), explicit);
  const noZone = { sport: "nba" };
  assert.equal(withLocalScoreboardDate(tool, schema, noZone, "America/Los_Angeles", lateEvening), noZone, "a schema without timezone is unchanged");
  const other = { sport: "nba" };
  assert.equal(withLocalScoreboardDate("polymarket_get_sports_events", tzSchema, other, "America/Los_Angeles", lateEvening), other);
});

test("takeTimeZone parses --time-zone and removes it from args", () => {
  const args = ["games", "--time-zone", "America/Sao_Paulo", "today"];
  assert.equal(cli.takeTimeZone(args), "America/Sao_Paulo");
  assert.deepEqual(args, ["games", "today"]);
  const plain = ["games", "today"];
  assert.equal(cli.takeTimeZone(plain), undefined);
  assert.deepEqual(plain, ["games", "today"]);
});

test("takeTimeZone rejects missing, unknown, malformed or repeated zones", () => {
  for (const bad of [
    ["q", "--time-zone"],
    ["q", "--time-zone", "--json"],
    ["q", "--time-zone", "Mars/Olympus"],
    ["q", "--time-zone", "+05:00"],
    ["q", "--time-zone", "UTC", "--time-zone", "UTC"],
  ]) {
    assert.throws(() => cli.takeTimeZone([...bad]), /--time-zone/);
  }
});
