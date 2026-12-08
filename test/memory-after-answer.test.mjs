import test from "node:test";
import assert from "node:assert/strict";

import { answerLoopTools, MEMORY_WRITE_TOOLS, sportsclawEngine } from "../dist/engine.js";
import { memorySection } from "../dist/prompts/system.js";

test("the answer loop never offers a memory write tool, with or without a routed list", () => {
  const all = ["football_get_season_standings", "update_context", "update_fan_profile", "update_soul", "reflect", "evolve_strategy", "consolidate_memory"];
  assert.deepEqual(answerLoopTools(undefined, all), ["football_get_season_standings", "consolidate_memory"]);
  assert.deepEqual(answerLoopTools(["update_fan_profile", "nba_get_leaders"], all), ["nba_get_leaders"]);
  assert.equal(MEMORY_WRITE_TOOLS.size, 5);
});

test("the answer prompt does not ask for memory tools; the memory-write prompt does", () => {
  const answer = memorySection(false, true);
  for (const name of MEMORY_WRITE_TOOLS) assert.ok(!answer.includes("`" + name + "`"), `${name} in the answer prompt`);
  assert.match(answer, /saved automatically after your answer/);
  const write = memorySection(false);
  assert.match(write, /update_fan_profile/);
  assert.match(write, /update_soul/);
  assert.ok(!memorySection(true).includes("`update_fan_profile` after EVERY"));
});

test("settleDeferredMemory: returns at once with nothing pending, waits for a pending write, stops at the bound", async () => {
  const engine = Object.create(sportsclawEngine.prototype);
  engine._deferredMemory = null;
  await engine.settleDeferredMemory(10);
  let done = false;
  engine._deferredMemory = new Promise((resolve) => setTimeout(() => { done = true; resolve(); }, 30));
  await engine.settleDeferredMemory(1000);
  assert.equal(done, true);
  engine._deferredMemory = new Promise(() => {});
  const started = Date.now();
  await engine.settleDeferredMemory(50);
  assert.ok(Date.now() - started < 1000);
});
