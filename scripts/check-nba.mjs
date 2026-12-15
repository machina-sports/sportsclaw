// Use the engine's deterministic data-answer path. No remote model or credentials.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataAnswer } from "../dist/data-answer.js";
import { readMachinaSportsEvent } from "../dist/schema/machina-sports.js";

const dir = process.argv[2];
const read = file => JSON.parse(readFileSync(join(dir, file), "utf8"));
const doc = read("envelope.json");
const event = readMachinaSportsEvent(doc);
const source = read("observation.json").observation.raw.event;
assert.equal(event.competition.name, "NBA");
assert.equal(event.rights.prototypeOnly, true);
assert.equal(event.rights.commercialUse, false);
assert.equal(event.temporalEvidence?.source_value ?? event.startTime, source.start_time);
const ids = doc.machina_sports_schema.provider_ids.filter(row => row.entity_type === "event");
assert.equal(ids.length, 1);
assert.equal(ids[0].machina_id, event.eventId);
assert.equal(ids[0].provider_id, source.id);
const query = "What is the NBA matchup and score?";
const tool = { toolName: "nba_get_scoreboard", input: { date: source.game_date },
  output: JSON.stringify({ status: true, data: { events: [source] } }), isError: false };
const answer = dataAnswer(query, [tool]);
assert.ok(answer, "No verified scoreboard answer");
for (const side of ["home", "away"]) {
  const native = source.competitors.find(c => c.home_away === side);
  const team = event.participants.find(p => p.role === side);
  assert.equal(native.team.name, team.name);
  assert.equal(String(native.score), team.score);
  const expected = source.status === "not_started" ? team.name : team.name + " " + team.score;
  assert.ok(answer.includes(expected), "Answer omitted " + expected);
}
writeFileSync(join(dir, "turn.json"), JSON.stringify({ query, tool, answer, event }, null, 2));
