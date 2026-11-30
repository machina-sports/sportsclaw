import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withCatalogCache } from "../dist/cache/catalog-cache.js";

const counter = (result) => {
  const run = async () => { run.calls++; return result; };
  run.calls = 0;
  return run;
};
const ok = { content: JSON.stringify({ status: true, data: { competitions: ["premier-league"] } }) };

test("a catalog tool is fetched once and then served from disk, with the time it was fetched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  const run = counter(ok);
  const first = await withCatalogCache("football_get_competitions", {}, run, dir);
  const second = await withCatalogCache("football_get_competitions", {}, run, dir);
  assert.equal(run.calls, 1);
  assert.equal(second.content, first.content);
  assert.ok(second.fetchedAt <= Date.now() && second.fetchedAt > Date.now() - 5_000);
});

test("different arguments are different entries; an entry older than 6 h is fetched again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  const run = counter(ok);
  await withCatalogCache("football_get_competitions", { a: 1 }, run, dir);
  await withCatalogCache("football_get_competitions", { a: 2 }, run, dir);
  assert.equal(run.calls, 2);
  const old = new Date(Date.now() - 7 * 3_600_000);
  for (const f of readdirSync(dir)) utimesSync(join(dir, f), old, old);
  await withCatalogCache("football_get_competitions", { a: 1 }, run, dir);
  assert.equal(run.calls, 3);
});

test("an empty list is not kept, and search_team is a catalog tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  const empty = counter({ content: JSON.stringify({ status: true, data: { results: [] } }) });
  await withCatalogCache("football_search_team", { query: "Nobody" }, empty, dir);
  await withCatalogCache("football_search_team", { query: "Nobody" }, empty, dir);
  assert.equal(empty.calls, 2);
  const found = counter({ content: JSON.stringify({ status: true, data: { results: [{ team: { id: "874" } }] } }) });
  await withCatalogCache("football_search_team", { query: "Corinthians" }, found, dir);
  await withCatalogCache("football_search_team", { query: "Corinthians" }, found, dir);
  assert.equal(found.calls, 1);
});

test("errors and other tools are never cached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  const failing = counter({ content: "{}", isError: true });
  await withCatalogCache("football_get_competitions", {}, failing, dir);
  await withCatalogCache("football_get_competitions", {}, failing, dir);
  assert.equal(failing.calls, 2);
  const standings = counter(ok);
  await withCatalogCache("football_get_season_standings", {}, standings, dir);
  await withCatalogCache("football_get_season_standings", {}, standings, dir);
  assert.equal(standings.calls, 2);
  assert.deepEqual(readdirSync(dir), []);
});
