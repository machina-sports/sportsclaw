/**
 * Media lines — facts from tool results, drafted lines, and the checks every line must pass.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { describe, it, after } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const { collectFacts, draftLines, checkLines, jobLineChecker, LinesError } = await import(join(repoRoot, "dist/media/lines.js"));
const { LocalJobRunner } = await import(join(repoRoot, "dist/media/jobs.js"));
const { ArtifactStore } = await import(join(repoRoot, "dist/media/artifacts.js"));
const { bundleSha256, approvedJobKinds, JOB_ALLOWLIST_ENV } = await import(join(repoRoot, "dist/media/bundle.js"));

const tmp = mkdtempSync(join(tmpdir(), "lines-test-"));
// Sealed bundles go to os.tmpdir(); keep ours private (see media-jobs.test.mjs).
const SEAL_TMP = join(tmp, "sealed");
mkdirSync(SEAL_TMP);
process.env.TMPDIR = SEAL_TMP;
after(() => rmSync(tmp, { recursive: true, force: true }));

const EVENTS = [
  { eventId: "ev_1", actionId: "1", period: 1, clockSec: 312, label: "Jokic 3PT jump shot", type: "shot", people: ["Nikola Jokic"], videoSec: 40, startSec: 34, endSec: 44 },
  { eventId: "ev_2", actionId: "2", period: 4, clockSec: 15, label: "Murray driving layup", type: "shot", people: ["Jamal Murray"], videoSec: 900, startSec: 894, endSec: 904 },
];
const FACTS = [{ factId: "fact_1", toolName: "nba_box_score", output: '{"player":"Nikola Jokic","pts":38}' }];

describe("collectFacts", () => {
  it("numbers data-tool results in order and leaves errors out", () => {
    const facts = collectFacts([
      { toolName: "nba_box_score", toolCallId: "a", input: {}, output: '{"pts":38}', isError: false },
      { toolName: "nba_scores", toolCallId: "b", input: {}, output: "timeout", isError: true },
      { toolName: "nba_standings", toolCallId: "c", input: {}, output: "Nuggets 50-20", isError: false },
    ]);
    assert.deepEqual(facts, [
      { factId: "fact_1", toolName: "nba_box_score", output: '{"pts":38}' },
      { factId: "fact_2", toolName: "nba_standings", output: "Nuggets 50-20" },
    ]);
  });

  const r = (toolName, output) => ({ toolName, toolCallId: toolName, input: {}, output, isError: false });

  it("leaves out skill docs, skill scripts and the pipeline's own tools; numbering skips them", () => {
    const facts = collectFacts([
      r("skill_read_reference", "Example: Jokic scores 41."),
      r("skill_run_script", "41"),
      r("media_job_status", '{"state":"succeeded"}'),
      r("story_check_lines", "[]"),
      r("speech_say", "ok"),
      r("nba_box_score", '{"pts":38}'),
    ]);
    assert.deepEqual(facts, [{ factId: "fact_1", toolName: "nba_box_score", output: '{"pts":38}' }]);
  });

  it("a number only in a skill reference doc does not back a line", async () => {
    const facts = collectFacts([r("skill_read_reference", "Example: Jokic scores 41.")]);
    const { verdicts } = await checkLines({ lines: [{ text: "Jokic scores 41.", cites: ["fact_1"] }], events: EVENTS, facts });
    assert.equal(verdicts[0].ok, false);
    assert.deepEqual(verdicts[0].reasons, ["unknown_cite", "unsupported_number"]);
  });

  it("isDataTool returning false drops a result; true keeps it", () => {
    const results = [r("nba_box_score", "38"), r("weather", "21C")];
    assert.deepEqual(collectFacts(results, { isDataTool: (t) => t !== "weather" }), [{ factId: "fact_1", toolName: "nba_box_score", output: "38" }]);
    assert.equal(collectFacts(results, { isDataTool: () => true }).length, 2);
  });
});

describe("checkLines (built-in checks)", () => {
  it("a cite naming no known event or fact -> unknown_cite", async () => {
    const { verdicts, passed } = await checkLines({ lines: [{ text: "Jokic hits from deep.", cites: ["ev_x"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(verdicts, [{ text: "Jokic hits from deep.", ok: false, reasons: ["unknown_cite"] }]);
    assert.deepEqual(passed, []);
  });

  it("a line with no cites -> no_cite", async () => {
    const { verdicts } = await checkLines({ lines: [{ text: "What a night.", cites: [] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(verdicts, [{ text: "What a night.", ok: false, reasons: ["no_cite"] }]);
  });

  it("a number not in the cited evidence -> unsupported_number; citing a fact that holds it passes", async () => {
    const bad = await checkLines({ lines: [{ text: "Jokic scores 38.", cites: ["ev_1"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(bad.verdicts, [{ text: "Jokic scores 38.", ok: false, reasons: ["unsupported_number"], unsupported: ["38"] }]);
    const good = await checkLines({ lines: [{ text: "Jokic scores 38.", cites: ["ev_1", "fact_1"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(good.verdicts, [{ text: "Jokic scores 38.", ok: true, reasons: [] }]);
  });

  it("the clock the writer is shown (period N m:ss) is evidence: 'with 15 seconds left' passes, 16 does not", async () => {
    const good = await checkLines({ lines: [{ text: "Murray scores with 15 seconds left.", cites: ["ev_2"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(good.verdicts, [{ text: "Murray scores with 15 seconds left.", ok: true, reasons: [] }]);
    const bad = await checkLines({ lines: [{ text: "Murray scores with 16 seconds left.", cites: ["ev_2"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(bad.verdicts[0].reasons, ["unsupported_number"]);
    // ev_1's clock is 312 s, shown as 5:12.
    const shown = await checkLines({ lines: [{ text: "Jokic hits at 5:12 of the first.", cites: ["ev_1"] }], events: EVENTS, facts: FACTS });
    assert.equal(shown.verdicts[0].ok, true, JSON.stringify(shown.verdicts));
  });

  it("an event's numbers are evidence: with the margin of its score there, 'leads by eleven' passes, thirteen does not", async () => {
    const shot = "Army's number 12 makes a three point shot against Marine Corps, assisted by number 10";
    const ev = (label, numbers) => [{ eventId: "ev_9", actionId: "9", period: 2, clockSec: 200, label, type: "shot", people: [], videoSec: 50, startSec: 44, endSec: 54, ...(numbers ? { numbers } : {}) }];
    // What the skill's index job writes for a label that ends with the score: the margin, as a number.
    const scored = ev(`${shot} (ARMY 32, USMC 21)`, [11]);
    for (const text of ["Twelve rises up and fires away. Army leads by eleven points now.", "Army leads by 11 points now."]) {
      const good = await checkLines({ lines: [{ text, cites: ["ev_9"] }], events: scored, facts: [] });
      assert.deepEqual(good.verdicts, [{ text, ok: true, reasons: [] }]);
    }
    const bad = await checkLines({ lines: [{ text: "Army leads by thirteen points now.", cites: ["ev_9"] }], events: scored, facts: [] });
    assert.deepEqual(bad.verdicts[0].reasons, ["unsupported_number"]);
    assert.deepEqual(bad.verdicts[0].unsupported, ["13"]);
    // The engine no longer reads a score out of a label: without numbers, the same label backs no margin.
    for (const label of [`${shot} (ARMY 32, USMC 21)`, shot]) {
      const none = await checkLines({ lines: [{ text: "Army leads by eleven points now.", cites: ["ev_9"] }], events: ev(label), facts: [] });
      assert.deepEqual(none.verdicts[0].reasons, ["unsupported_number"]);
      assert.deepEqual(none.verdicts[0].unsupported, ["11"]);
    }
    // An event's numbers back only lines that cite it.
    const other = await checkLines({ lines: [{ text: "Army leads by eleven points now.", cites: ["ev_1"] }], events: [...scored, { ...scored[0], eventId: "ev_1", numbers: undefined }], facts: [] });
    assert.deepEqual(other.verdicts[0].unsupported, ["11"]);
  });

  it("an unsupported_number verdict names its numbers, each once; a passing line has no such field", async () => {
    const bad = await checkLines({ lines: [{ text: "Jokic scores 38, then 38 more and 14 boards.", cites: ["ev_1"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(bad.verdicts[0].reasons, ["unsupported_number"]);
    assert.deepEqual(bad.verdicts[0].unsupported, ["38", "14"]);
    const good = await checkLines({ lines: [{ text: "Jokic scores 38.", cites: ["fact_1"] }], events: EVENTS, facts: FACTS });
    assert.equal("unsupported" in good.verdicts[0], false);
    const noCite = await checkLines({ lines: [{ text: "What a night.", cites: [] }], events: EVENTS, facts: FACTS });
    assert.equal("unsupported" in noCite.verdicts[0], false);
  });

  it("collects every reason of a line", async () => {
    const { verdicts } = await checkLines({ lines: [{ text: "Jokic scores 38.", cites: ["ev_x", "ev_1"] }], events: EVENTS, facts: FACTS });
    assert.deepEqual(verdicts[0].reasons, ["unknown_cite", "unsupported_number"]);
  });

  it("passed holds only passing lines, numbered line_1.. in order", async () => {
    const { verdicts, passed } = await checkLines({
      lines: [
        { text: "Jokic from deep.", cites: ["ev_1"] },
        { text: "Nobody saw it coming.", cites: [] },
        { text: "Murray finishes at the rim.", cites: ["ev_2"] },
      ],
      events: EVENTS,
      facts: FACTS,
    });
    assert.deepEqual(verdicts.map((v) => v.ok), [true, false, true]);
    assert.deepEqual(passed, [
      { text: "Jokic from deep.", cites: ["ev_1"], lineId: "line_1" },
      { text: "Murray finishes at the rim.", cites: ["ev_2"], lineId: "line_2" },
    ]);
  });
});

describe("checkLines (skill checker)", () => {
  const LINES = [
    { text: "Jokic from deep.", cites: ["ev_1"] },
    { text: "The crowd goes wild.", cites: ["ev_2"] },
  ];

  it("a checker verdict ok:false fails a line the built-in checks passed, keeping its reason", async () => {
    let seen;
    const checker = async (lines, evidence) => {
      seen = { lines, evidence };
      return lines.map((l) => ({ text: l.text, ok: !l.text.includes("crowd"), reasons: l.text.includes("crowd") ? ["crowd_not_in_record"] : [] }));
    };
    const { verdicts, passed } = await checkLines({ lines: LINES, events: EVENTS, facts: FACTS, checker });
    assert.deepEqual(seen, { lines: LINES, evidence: { events: EVENTS, facts: FACTS } });
    assert.deepEqual(verdicts, [
      { text: "Jokic from deep.", ok: true, reasons: [] },
      { text: "The crowd goes wild.", ok: false, reasons: ["crowd_not_in_record"] },
    ]);
    assert.deepEqual(passed.map((l) => l.lineId), ["line_1"]);
  });

  it("the checker runs on lines the built-in checks failed; reasons are built-in then checker", async () => {
    const checker = async (lines) => lines.map((l) => ({ text: l.text, ok: false, reasons: ["nope"] }));
    const { verdicts } = await checkLines({ lines: [{ text: "x", cites: [] }], events: EVENTS, facts: FACTS, checker });
    assert.deepEqual(verdicts, [{ text: "x", ok: false, reasons: ["no_cite", "nope"] }]);
  });

  it("a checker verdict ok:false with no reasons gets the reason checker_refused", async () => {
    const checker = async (lines) => lines.map((l) => ({ text: l.text, ok: false, reasons: [] }));
    const { verdicts } = await checkLines({ lines: [LINES[0]], events: EVENTS, facts: FACTS, checker });
    assert.deepEqual(verdicts, [{ text: LINES[0].text, ok: false, reasons: ["checker_refused"] }]);
  });

  it("a checker that throws or answers the wrong length fails every line with checker_failed", async () => {
    for (const checker of [async () => { throw new Error("boom"); }, async () => [{ text: "Jokic from deep.", ok: true, reasons: [] }]]) {
      const { verdicts, passed } = await checkLines({ lines: LINES, events: EVENTS, facts: FACTS, checker });
      assert.deepEqual(verdicts.map((v) => v.reasons), [["checker_failed"], ["checker_failed"]]);
      assert.deepEqual(passed, []);
    }
  });
});

describe("jobLineChecker", () => {
  const SKILL = "pack-lines";
  const pack = join(tmp, "packs", SKILL);
  cpSync(join(repoRoot, "test/fixtures/media/pack-lines"), pack, { recursive: true });

  let n = 0;
  async function setup() {
    const sha = await bundleSha256(pack);
    const env = { [JOB_ALLOWLIST_ENV]: JSON.stringify([{ skill: SKILL, kind: "check-lines", bundleSha256: sha }]) };
    const decls = await approvedJobKinds([{ id: SKILL, name: SKILL, description: "", body: "", dir: pack }], env);
    const workspaceDir = join(tmp, `ws-${n++}`);
    mkdirSync(workspaceDir, { recursive: true });
    const runner = new LocalJobRunner({ store: new ArtifactStore({ workspaceDir, runId: "run_1" }), config: { workspaceDir } });
    return { runner, skill: { skillDir: pack, bundleSha256: sha, decls } };
  }

  it("runs the check-lines job and its verdicts fail a line", async () => {
    const { runner, skill } = await setup();
    const { verdicts, passed } = await checkLines({
      lines: [{ text: "Jokic from deep.", cites: ["ev_1"] }, { text: "The crowd goes wild.", cites: ["ev_2"] }],
      events: EVENTS,
      facts: FACTS,
      checker: jobLineChecker({ runner, skill }),
    });
    assert.deepEqual(verdicts, [
      { text: "Jokic from deep.", ok: true, reasons: [] },
      { text: "The crowd goes wild.", ok: false, reasons: ["crowd_not_in_record"] },
    ]);
    assert.deepEqual(passed.map((l) => l.text), ["Jokic from deep."]);
  });

  it("fails closed: a failed job, a short verdict list, or an unapproved kind fails every line", async () => {
    const { runner, skill } = await setup();
    for (const [first, kind] of [["crash", undefined], ["short", undefined], ["Jokic from deep.", "no-such-kind"]]) {
      const lines = [{ text: first, cites: ["ev_1"] }, { text: "Murray at the rim.", cites: ["ev_2"] }];
      const verdicts = await jobLineChecker({ runner, skill, kind })(lines, { events: EVENTS, facts: FACTS });
      assert.deepEqual(verdicts, lines.map((l) => ({ text: l.text, ok: false, reasons: ["checker_failed"] })), `${first} / ${kind}`);
    }
  });
});

/** Runs `fn(baseUrl, prompts)` against a chat server that answers every request with `reply` (an array: the nth reply, then the last). */
async function withModel(reply, fn) {
  const prompts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      prompts.push(JSON.parse(body).messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        id: "c1", object: "chat.completion", created: 1, model: "writer",
        choices: [{ index: 0, message: { role: "assistant", content: Array.isArray(reply) ? reply[Math.min(prompts.length, reply.length) - 1] : reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/v1`, prompts);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
const writerAt = (baseUrl) => ({ roles: { writer: { route: "nim", model: "writer", baseUrl } } });

describe("draftLines", () => {
  const LINES = [{ text: "Jokic from deep.", cites: ["ev_1"] }, { text: "Murray at the rim.", cites: ["ev_2"] }];

  it("returns the writer's JSON array of lines, and the prompt carries brief, events, facts and maxLines", async () => {
    await withModel(JSON.stringify(LINES), async (baseUrl, prompts) => {
      const lines = await draftLines({ inference: writerAt(baseUrl), brief: "A Nuggets recap.", events: EVENTS, facts: FACTS, maxLines: 4 });
      assert.deepEqual(lines, LINES);
      assert.equal(prompts.length, 1);
      for (const s of ["A Nuggets recap.", "ev_1", "Jokic 3PT jump shot", "Nikola Jokic", "fact_1", '"pts":38', "4"]) {
        assert.ok(prompts[0].includes(s), `prompt lacks ${s}`);
      }
    });
  });

  it("with no guide the prompt is exactly the 0.31.0 prompt", async () => {
    await withModel(JSON.stringify(LINES), async (baseUrl, prompts) => {
      await draftLines({ inference: writerAt(baseUrl), brief: "A Nuggets recap.", events: EVENTS, facts: FACTS, maxLines: 4 });
      assert.equal(prompts[0], [
        "Write the spoken lines of a sports story.",
        "Brief: A Nuggets recap.",
        "",
        "Events from the official play-by-play (eventId | period | clock | label | people):",
        "- ev_1 | period 1 | 5:12 | Jokic 3PT jump shot | Nikola Jokic",
        "- ev_2 | period 4 | 0:15 | Murray driving layup | Jamal Murray",
        "",
        "Facts from data tools (factId: output):",
        '- fact_1: {"player":"Nikola Jokic","pts":38}',
        "",
        "Write at most 4 lines. Every line must cite the eventIds and factIds that back it, and say nothing they do not.",
        'Reply with only a JSON array of {"text": string, "cites": string[]} and nothing else.',
      ].join("\n"));
    });
  });

  it("a guide reaches the writer word for word, after the brief and before the events, whatever the brief says", async () => {
    const guide = "One line per play; each line cites exactly one eventId.\n  At most 14 words a line.\nNo \"as\" or \"while\".";
    await withModel(JSON.stringify(LINES), async (baseUrl, prompts) => {
      await draftLines({ inference: writerAt(baseUrl), brief: "A Nuggets recap.", guide, events: EVENTS, facts: FACTS, maxLines: 4 });
      const at = (text) => prompts[0].indexOf(text);
      assert.ok(at(guide) > at("Brief: A Nuggets recap."), "the guide follows the brief");
      assert.ok(at(guide) < at("Events from the official play-by-play"), "the guide comes before the events");
      assert.ok(prompts[0].endsWith('Reply with only a JSON array of {"text": string, "cites": string[]} and nothing else.'), "the reply format stays last");
    });
  });

  it("accepts a single ```json fence and keeps only the first maxLines", async () => {
    await withModel("```json\n" + JSON.stringify(LINES) + "\n```", async (baseUrl) => {
      const lines = await draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 1 });
      assert.deepEqual(lines, [LINES[0]]);
    });
  });

  it("parseDraft accepts an array wrapped in prose or an untagged fence", async () => {
    for (const reply of [
      "Here are the lines:\n" + JSON.stringify(LINES) + "\nHope that works.",
      "```\n" + JSON.stringify(LINES) + "\n```",
      "Sure.\n```JSON\n" + JSON.stringify(LINES, null, 2) + "\n```",
    ]) {
      await withModel(reply, async (baseUrl) => {
        const lines = await draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 4 });
        assert.deepEqual(lines, LINES, reply);
      });
    }
  });

  it("a wrapped reply with no usable array is still draft_unusable", async () => {
    const isUnusable = (err) => err instanceof LinesError && err.code === "draft_unusable";
    for (const reply of [
      "Lines: [Jokic from deep] and [Murray at the rim]",
      'Here: [{"text":"","cites":[]}] done',
      'Here: [{"text":"x","cites":"ev_1"}] done',
      "Each line is {text, cites: string[]}.",
      "Nothing to say: [] sorry",
    ]) {
      await withModel(reply, async (baseUrl) => {
        await assert.rejects(draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 3 }), isUnusable, reply);
      });
    }
  });

  it("an unusable reply gets the same prompt once more: a usable second reply is the draft, both receipts recorded", async () => {
    await withModel(['[{"text":"Jokic from deep.","cites":["ev_1"]}', JSON.stringify(LINES)], async (baseUrl, prompts) => {
      const receipts = [];
      const lines = await draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 4, onReceipt: (r) => receipts.push(r) });
      assert.deepEqual(lines, LINES);
      assert.equal(prompts.length, 2);
      assert.equal(prompts[1], prompts[0]);
      assert.equal(receipts.length, 2);
    });
  });

  it("unusable twice -> draft_unusable after exactly two calls; a usable first reply makes one call", async () => {
    await withModel("Here are your lines: Jokic from deep.", async (baseUrl, prompts) => {
      const receipts = [];
      await assert.rejects(
        draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 3, onReceipt: (r) => receipts.push(r) }),
        (err) => err instanceof LinesError && err.code === "draft_unusable",
      );
      assert.equal(prompts.length, 2);
      assert.equal(receipts.length, 2);
    });
    await withModel(JSON.stringify(LINES), async (baseUrl, prompts) => {
      await draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 3 });
      assert.equal(prompts.length, 1);
    });
  });

  it("a failed writer call is not asked again", async () => {
    // 400: the provider SDK itself does not retry it, so every request seen is one draftLines made.
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => { calls++; res.statusCode = 400; res.end("bad request"); });
    });
    let calls = 0;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await assert.rejects(
        draftLines({ inference: writerAt(`http://127.0.0.1:${server.address().port}/v1`), brief: "b", events: EVENTS, facts: FACTS, maxLines: 3 }),
        (err) => !(err instanceof LinesError),
      );
      assert.equal(calls, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("throws draft_unusable on prose, a wrong shape, or the mock route's echo", async () => {
    const isUnusable = (err) => err instanceof LinesError && err.code === "draft_unusable";
    for (const reply of ["Here are your lines: Jokic from deep.", '[{"text":"","cites":[]}]', '[{"text":"x","cites":"ev_1"}]', '{"text":"x"}']) {
      await withModel(reply, async (baseUrl) => {
        await assert.rejects(draftLines({ inference: writerAt(baseUrl), brief: "b", events: EVENTS, facts: FACTS, maxLines: 3 }), isUnusable, reply);
      });
    }
    await assert.rejects(
      draftLines({ inference: { roles: { writer: { route: "mock", model: "m" } } }, brief: "b", events: EVENTS, facts: FACTS, maxLines: 3 }),
      isUnusable,
    );
  });
});
