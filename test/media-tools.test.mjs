/**
 * Media story tools: the agent runs every step, and the engine enforces the order.
 * Real job runner, real artifact store, a fixture pack (test/fixtures/media/pack-story),
 * a local chat server as the writer, the mock speech route and a tiny generated mp4.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { after, describe, it } from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "media-tools-test-"));
// Sealed bundles go to os.tmpdir(); keep ours private so tests that watch the shared tmpdir are not disturbed.
mkdirSync(join(tmp, "sealed"));
process.env.TMPDIR = join(tmp, "sealed");

// Engine state lives under the temp HOME (as in run-detailed.test.mjs).
for (const dir of ["memory", "schemas", "agents", "sessions"]) mkdirSync(join(tmp, "home", dir), { recursive: true });
Object.assign(process.env, {
  HOME: join(tmp, "home"),
  SPORTSCLAW_MEMORY_DIR: join(tmp, "home", "memory"),
  sportsclaw_SCHEMA_DIR: join(tmp, "home", "schemas"),
  SPORTSCLAW_AGENTS_DIR: join(tmp, "home", "agents"),
  SPORTSCLAW_SESSION_DIR: join(tmp, "home", "sessions"),
  SPORTSCLAW_MEMORY_PROVIDER: "file",
});
for (const key of ["SPORTSCLAW_SKILLS", "sportsclaw_SKILLS", "SPORTSCLAW_MEMORY_BACKEND", "HINDSIGHT_BASE_URL", "SPORTSCLAW_MEDIA_RIGHTS_CHECK"]) {
  delete process.env[key];
}
globalThis.AI_SDK_LOG_WARNINGS = false;

const { createMediaTools, MEDIA_TOOL_NAMES } = await import(join(repoRoot, "dist/media/tools.js"));
const { ArtifactStore } = await import(join(repoRoot, "dist/media/artifacts.js"));
const { bundleSha256, JOB_ALLOWLIST_ENV } = await import(join(repoRoot, "dist/media/bundle.js"));
const { buildRunManifest } = await import(join(repoRoot, "dist/run-manifest.js"));
const { MediaPrep } = await import(join(repoRoot, "dist/media/prep.js")).catch(() => ({}));
const { MockLanguageModelV3 } = await import("ai/test");
const { sportsclawEngine } = await import(join(repoRoot, "dist/engine.js"));

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const HAVE_FFMPEG = spawnSync(FFMPEG, ["-version"]).status === 0;
const HAVE_DRAWTEXT = HAVE_FFMPEG &&
  /drawtext/.test(spawnSync(FFMPEG, ["-hide_banner", "-filters"], { encoding: "utf-8" }).stdout ?? "");
const NO_FFMPEG = !HAVE_FFMPEG && "FFmpeg not available";

const SKILL = "pack-story";
const pack = join(tmp, "packs", SKILL);
cpSync(join(repoRoot, "test/fixtures/media/pack-story"), pack, { recursive: true });
const SHA = await bundleSha256(pack);
const GUIDES = [{ id: SKILL, name: SKILL, description: "", body: "", dir: pack }];
const APPROVED = ["make-index", "check-lines", "hand-off", "render-video"];
const allow = (kinds) => ({ [JOB_ALLOWLIST_ENV]: JSON.stringify(kinds.map((kind) => ({ skill: SKILL, kind, bundleSha256: SHA }))) });
const RIGHTS = { rightsHolder: "League", licenseRef: "L-1", clearedForClipping: true };

// A 12-second source (or plain bytes when FFmpeg is missing; then only tests that need no probe run).
const SOURCE = join(tmp, "source.mp4");
if (HAVE_FFMPEG) {
  const gen = spawnSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "testsrc=duration=12:size=160x90:rate=10",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "mpeg4", "-q:v", "5", "-g", "10",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", SOURCE], { encoding: "utf-8" });
  assert.equal(gen.status, 0, gen.stderr);
} else {
  writeFileSync(SOURCE, "not a video");
}
const SOURCE_SHA = createHash("sha256").update(readFileSync(SOURCE)).digest("hex");
/** The operator's clearance for the test source (every workspace holds a copy of the same bytes). */
const CLEARED = [{ ...RIGHTS, sourceSha256: SOURCE_SHA }];

const EVENTS = [
  { eventId: "ev_1", actionId: "1", period: 1, clockSec: 30, label: "Smith 3PT jump shot", type: "3pt", people: ["Ann Smith"], videoSec: 3, startSec: 1, endSec: 5 },
  { eventId: "ev_2", actionId: "2", period: 1, clockSec: 50, label: "Jones layup", type: "2pt", people: ["Bea Jones"], videoSec: 8, startSec: 6, endSec: 10 },
];
const WRITER_LINES = [
  { text: "Smith hits from deep.", cites: ["ev_1"] },
  { text: "The crowd roars for Jones.", cites: ["ev_2"] },
  { text: "Smith finished with 38 points.", cites: ["fact_1"] },
];
const RESULTS = [{ toolName: "stats_get_player", toolCallId: "c1", input: {}, output: '{"player":"Ann Smith","pts":38}', isError: false }];

// The writer role: a chat server answering every request with WRITER_LINES. writerPrompts keeps what it was sent.
const writerPrompts = [];
const writer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    writerPrompts.push(JSON.parse(body).messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      id: "c1", object: "chat.completion", created: 1, model: "writer",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(WRITER_LINES) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
  });
});
await new Promise((resolve) => writer.listen(0, "127.0.0.1", resolve));
const INFERENCE = {
  roles: {
    writer: { route: "nim", model: "writer", baseUrl: `http://127.0.0.1:${writer.address().port}/v1` },
    // Jobs call this one through the role proxy (scripts/ask_proxy.py).
    eyes: { route: "nim", model: "eyes-model", baseUrl: `http://127.0.0.1:${writer.address().port}/v1` },
  },
  speech: { route: "mock", voice: "v1" },
};

const disposers = [];
after(async () => {
  for (const d of disposers) await d().catch(() => undefined);
  await new Promise((resolve) => writer.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function newWorkspace() {
  const ws = join(tmp, `ws-${n++}`);
  mkdirSync(join(ws, "media"), { recursive: true });
  cpSync(SOURCE, join(ws, "media", "game.mp4"));
  return ws;
}

async function make(over = {}) {
  const workspaceDir = over.workspaceDir ?? newWorkspace();
  const runId = over.runId ?? `run_${n++}`;
  const media = await createMediaTools({
    config: { workspaceDir, clearances: CLEARED, ...over.config },
    guides: over.guides ?? GUIDES,
    inference: "inference" in over ? over.inference : INFERENCE,
    runId,
    getToolResults: () => over.results ?? RESULTS,
    env: { ...process.env, ...(over.allowlist ? { [JOB_ALLOWLIST_ENV]: JSON.stringify(over.allowlist) } : allow(over.kinds ?? APPROVED)) },
    isDataTool: over.isDataTool ?? ((name) => name === "stats_get_player"),
    ...(over.pythonPath ? { pythonPath: over.pythonPath } : {}),
    ...(over.onReceipt ? { onReceipt: over.onReceipt } : {}),
    ...(over.clearances ? { clearances: over.clearances } : {}),
    ...(over.prep ? { prep: over.prep } : {}),
  });
  disposers.push(media.dispose);
  const call = (name, input = {}) => media.tools[name].execute(input, {});
  return { workspaceDir, runId, media, call };
}

function ok(result) {
  assert.equal(result.error_code, undefined, `${result.error_code}: ${result.message}`);
  return result;
}

function refused(result, code) {
  assert.equal(result.error_code, code, JSON.stringify(result));
  assert.equal(typeof result.message, "string");
}

/** Open the source, run make-index, wait for it. */
async function openAndIndex(call, mode, skill = SKILL) {
  const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
  const job = ok(await call("media_job_start", {
    skill, kind: "make-index", input: { events: EVENTS, ...(mode ? { mode } : {}) }, sourceArtifactId: src.sourceArtifactId,
  }));
  const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
  assert.equal(st.state, "succeeded", st.error);
  const indexId = st.artifacts.find((a) => a.kind === "event-index").artifactId;
  return { src, job, st, indexId };
}

/** Everything up to spoken lines: index, facts, a checked set of lines, two voices. */
async function prepared(call) {
  const { src, indexId } = await openAndIndex(call);
  const facts = ok(await call("story_facts_collect"));
  const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: facts.factsArtifactId, lines: WRITER_LINES }));
  const voice = ok(await call("speech_synthesize", { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1", "line_2"] }));
  return { src, indexId, facts, checked, voices: voice.voices.map((v) => v.voiceArtifactId) };
}

const timelineOf = (p, extra = {}) => ({
  version: 1,
  sourceArtifactId: p.src.sourceArtifactId,
  linesArtifactId: p.checked.linesArtifactId,
  segments: [
    { kind: "clip", eventId: "ev_1", startSec: 1, endSec: 5, voiceArtifactId: p.voices[0], ...extra },
    { kind: "card", cardSeconds: 1, voiceArtifactId: p.voices[1] },
  ],
});

describe("media story tools: the whole chain", () => {
  it("open -> index job -> find -> facts -> draft -> check -> speak -> timeline -> render plain gives a video, every step recorded", { skip: NO_FFMPEG }, async () => {
    const receipts = [];
    const { media, call, workspaceDir, runId } = await make({ onReceipt: (r) => receipts.push(r) });
    const { src, job, indexId } = await openAndIndex(call);
    assert.ok(Math.abs(src.durationSec - 12) < 0.5, `duration ${src.durationSec}`);

    const found = ok(await call("media_find_events", { indexArtifactId: indexId, people: ["Ann Smith"] }));
    assert.deepEqual(found.events, [{
      eventId: "ev_1", period: 1, clock: "0:30", label: "Smith 3PT jump shot", people: ["Ann Smith"], type: "3pt", videoSec: 3, startSec: 1, endSec: 5,
    }]);

    const facts = ok(await call("story_facts_collect"));
    assert.deepEqual(facts.facts, [{ factId: "fact_1", toolName: "stats_get_player" }]);

    const draft = ok(await call("story_draft_lines", {
      indexArtifactId: indexId, eventIds: ["ev_1", "ev_2"], factsArtifactId: facts.factsArtifactId, brief: "Smith's night.",
    }));
    assert.deepEqual(draft.lines, WRITER_LINES);

    const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: facts.factsArtifactId, lines: draft.lines }));
    assert.deepEqual(checked.verdicts.map((v) => [v.ok, v.reasons]), [[true, []], [false, ["crowd_not_in_record"]], [true, []]]);
    assert.deepEqual(checked.passed, [
      { lineId: "line_1", text: "Smith hits from deep." },
      { lineId: "line_2", text: "Smith finished with 38 points." },
    ]);
    assert.equal(checked.rewritesLeft, 2);

    const spoken = ok(await call("speech_synthesize", { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1", "line_2"] }));
    const voices = spoken.voices.map((v) => v.voiceArtifactId);
    assert.equal(voices.length, 2);

    const p = { src, checked, voices };
    const built = ok(await call("story_timeline_build", { timeline: timelineOf(p, HAVE_DRAWTEXT ? { lineId: "line_1" } : {}) }));
    const video = ok(await call("story_render", { timelineArtifactId: built.timelineArtifactId }));
    assert.ok(Math.abs(video.durationSec - 5) < 0.5, `rendered ${video.durationSec}`);
    const store = new ArtifactStore({ workspaceDir, runId });
    await store.require(video.videoArtifactId, "video");

    assert.deepEqual(media.steps.map(({ input, ...step }) => step), [
      { tool: "media_source_open", artifactIds: [src.sourceArtifactId] },
      { tool: "media_job_start", artifactIds: [], jobId: job.jobId },
      { tool: "media_job_status", artifactIds: [indexId], jobId: job.jobId },
      { tool: "media_find_events", artifactIds: [] },
      { tool: "story_facts_collect", artifactIds: [facts.factsArtifactId] },
      { tool: "story_draft_lines", artifactIds: [], output: { lines: WRITER_LINES } },
      { tool: "story_check_lines", artifactIds: [checked.linesArtifactId], checker: `${SKILL}/check-lines` },
      { tool: "speech_synthesize", artifactIds: voices },
      { tool: "story_timeline_build", artifactIds: [built.timelineArtifactId] },
      { tool: "story_render", artifactIds: [video.videoArtifactId] },
    ]);
    // Each step records its input, so the manifest shows ids chaining step to step.
    assert.deepEqual(media.steps[1].input.sourceArtifactId, src.sourceArtifactId);
    assert.deepEqual(media.steps[3].input, { indexArtifactId: indexId, people: ["Ann Smith"] });
    assert.deepEqual(media.steps[7].input, { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1", "line_2"] });
    assert.equal(media.steps[9].input.timelineArtifactId, built.timelineArtifactId);

    const manifest = buildRunManifest({
      sportsclawVersion: "test", provider: "openai", model: "m", sampling: {}, maxOutputTokens: 1, maxTurns: 1, thinkingBudget: 0,
      env: {},
      trace: { offeredTools: [], toolSurfaceSha256: "x", providerWarnings: [], parallelAgents: false, mediaSteps: media.steps, mediaReceipts: receipts },
    });
    assert.deepEqual(manifest.run.media_steps, JSON.parse(JSON.stringify(media.steps)));
    const kinds = manifest.run.media_receipts.map((r) => `${r.kind}:${r.modelId ?? ""}:${r.status}`);
    assert.ok(kinds.includes("generate:eyes-model:completed"), `role-proxy receipt from the index job: ${kinds}`);
    assert.ok(kinds.includes("generate:writer:completed"), `writer receipt: ${kinds}`);
    assert.equal(kinds.filter((k) => k.startsWith("speech:")).length, 2, `speech receipts: ${kinds}`);
    for (const r of manifest.run.media_receipts) assert.ok(!JSON.stringify(r).includes("Smith"), "receipts carry no text");
  });

  it("a step's input keeps its shape with every string capped at 200 characters", async () => {
    const { media, call } = await make();
    const long = "x".repeat(300);
    refused(await call("media_find_events", { indexArtifactId: long }), "artifact_unknown");
    ok(await call("story_facts_collect", { note: long, nested: { list: [long, 7] } }));
    assert.deepEqual(media.steps.map((s) => s.input), [
      { indexArtifactId: "x".repeat(200) },
      { note: "x".repeat(200), nested: { list: ["x".repeat(200), 7] } },
    ]);
  });

  const manifestOf = (media) => buildRunManifest({
    sportsclawVersion: "test", provider: "openai", model: "m", sampling: {}, maxOutputTokens: 1, maxTurns: 1, thinkingBudget: 0,
    env: {},
    trace: { offeredTools: [], toolSurfaceSha256: "x", providerWarnings: [], parallelAgents: false, mediaSteps: media.steps },
  });

  it("a story_draft_lines step keeps the whole brief and the lines the writer returned, in the manifest too", async () => {
    const { media, call } = await make();
    const { indexId } = await openAndIndex(call);
    const brief = `Smith's night. ${"Rule. ".repeat(300)}`.slice(0, 2000);
    ok(await call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["ev_1", "ev_2"], brief }));
    const step = media.steps.at(-1);
    assert.equal(step.input.brief, brief, "all 2000 characters of the brief, not the first 200");
    assert.deepEqual(step.output, { lines: WRITER_LINES });
    const recorded = manifestOf(media).run.media_steps.at(-1);
    assert.equal(recorded.input.brief, brief);
    assert.deepEqual(recorded.output, { lines: WRITER_LINES });
    assert.equal(media.steps.filter((s) => "output" in s).length, 1, "only story_draft_lines records an output");
  });

  it("a refused story_draft_lines keeps the brief up to the tool's 2000-character limit; its other strings stay at 200", async () => {
    const { media, call } = await make();
    const { indexId } = await openAndIndex(call);
    refused(await call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["e".repeat(300)], brief: "b".repeat(2500) }), "invalid_input");
    const step = media.steps.at(-1);
    assert.equal(step.input.brief, "b".repeat(2000));
    assert.deepEqual(step.input.eventIds, ["e".repeat(200)]);
    assert.equal("output" in step, false);
    // A brief is kept whole only on story_draft_lines.
    refused(await call("media_find_events", { indexArtifactId: "nope", brief: "b".repeat(2500) }), "artifact_unknown");
    assert.equal(media.steps.at(-1).input.brief, "b".repeat(200));
  });

  it("a recorded line is cut at 1000 characters", async () => {
    const long = [{ text: "x".repeat(1500), cites: ["ev_1"] }];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          id: "c1", object: "chat.completion", created: 1, model: "writer",
          choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(long) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposers.push(() => new Promise((resolve) => server.close(resolve)));
    const roles = { ...INFERENCE.roles, writer: { route: "nim", model: "writer", baseUrl: `http://127.0.0.1:${server.address().port}/v1` } };
    const { media, call } = await make({ inference: { ...INFERENCE, roles } });
    const { indexId } = await openAndIndex(call);
    const out = ok(await call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["ev_1"], brief: "b" }));
    assert.equal(out.lines[0].text.length, 1500, "the agent gets the whole line");
    assert.deepEqual(media.steps.at(-1).output, { lines: [{ text: "x".repeat(1000), cites: ["ev_1"] }] });
  });

  it("a refused call is a step with its refusal code and no artifacts, in the manifest too", async () => {
    const { media, call } = await make({ config: { maxJobsPerRun: 1 } });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    refused(await call("media_job_start", { skill: SKILL, kind: "secret-kind", input: {} }), "unknown_kind");
    refused(await call("media_job_start", { skill: SKILL, kind: "make-index" }), "invalid_input");
    const input = { skill: SKILL, kind: "make-index", input: { events: EVENTS }, sourceArtifactId: src.sourceArtifactId };
    const job = ok(await call("media_job_start", input));
    refused(await call("media_job_start", input), "job_budget");
    assert.deepEqual(media.steps.map(({ input: _input, ...step }) => step), [
      { tool: "media_source_open", artifactIds: [src.sourceArtifactId] },
      { tool: "media_job_start", artifactIds: [], refused: "unknown_kind" },
      { tool: "media_job_start", artifactIds: [], refused: "invalid_input" },
      { tool: "media_job_start", artifactIds: [], jobId: job.jobId },
      { tool: "media_job_start", artifactIds: [], refused: "job_budget" },
    ]);
    assert.deepEqual(media.steps[1].input, { skill: SKILL, kind: "secret-kind", input: {} });
    const manifest = buildRunManifest({
      sportsclawVersion: "test", provider: "openai", model: "m", sampling: {}, maxOutputTokens: 1, maxTurns: 1, thinkingBudget: 0,
      env: {},
      trace: { offeredTools: [], toolSurfaceSha256: "x", providerWarnings: [], parallelAgents: false, mediaSteps: media.steps },
    });
    assert.deepEqual(manifest.run.media_steps.map((s) => s.refused ?? null), [null, "unknown_kind", "invalid_input", null, "job_budget"]);
  });
});

describe("media story tools: the writer gets the skill's writing rules from the engine", () => {
  const RULES = "One line per play; each line cites exactly one eventId.\nAt most 14 words a line.\n";
  /** A copy of the story pack under `id` whose jobs.json names a writing guide: its guide entry and allowlist. */
  async function packWithGuide(id, text = RULES) {
    const dir = join(tmp, "packs", id);
    cpSync(join(repoRoot, "test/fixtures/media/pack-story"), dir, { recursive: true });
    writeFileSync(join(dir, "scripts", "writing-guide.md"), text);
    const jobs = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ ...jobs, writingGuide: "writing-guide.md" }));
    const sha = await bundleSha256(dir);
    return {
      guide: { id, name: id, description: "", body: "", dir },
      allowlist: APPROVED.map((kind) => ({ skill: id, kind, bundleSha256: sha })),
    };
  }
  const draft = (call, indexId) => call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["ev_1", "ev_2"], brief: "Smith's night." });

  it("a declared guide reaches the writer word for word though the brief holds no rules, and the result names the skill", async () => {
    const guided = await packWithGuide("pack-guided");
    const { call, media } = await make({ guides: [guided.guide], allowlist: guided.allowlist });
    const { indexId } = await openAndIndex(call, undefined, "pack-guided");
    const out = ok(await draft(call, indexId));
    assert.deepEqual(out.lines, WRITER_LINES);
    assert.equal(out.writingGuide, "pack-guided");
    const prompt = writerPrompts.at(-1);
    assert.ok(prompt.includes("Brief: Smith's night."), prompt);
    assert.ok(prompt.includes(RULES), "the writer got the rules as the skill wrote them");
    assert.match(media.tools.story_draft_lines.description, /writing rules/);
    // The record shows whose rules the writer was given, and exactly which text.
    assert.deepEqual(media.steps.at(-1).output, {
      lines: WRITER_LINES,
      writingGuide: { skill: "pack-guided", sha256: createHash("sha256").update(RULES).digest("hex") },
    });
  });

  it("a skill that declares no guide: the prompt has no rules section and the result names none", async () => {
    const { call, media } = await make();
    const { indexId } = await openAndIndex(call);
    const out = ok(await draft(call, indexId));
    assert.equal("writingGuide" in out, false);
    assert.ok(!writerPrompts.at(-1).includes("Writing rules"), writerPrompts.at(-1));
    assert.doesNotMatch(media.tools.story_draft_lines.description, /writing rules/);
  });

  it("an index prepared in an earlier run takes the one approved skill's guide; with two such skills -> writing_guide_ambiguous", async () => {
    const guided = await packWithGuide("pack-guided-b");
    const other = await packWithGuide("pack-guided-c", "Other rules.");
    const first = await make({ guides: [guided.guide], allowlist: guided.allowlist });
    await openAndIndex(first.call, undefined, "pack-guided-b");

    // A later run finds the index shared: no job of this run made it.
    const later = await make({ workspaceDir: first.workspaceDir, guides: [guided.guide], allowlist: guided.allowlist });
    const src = ok(await later.call("media_source_open", { path: "media/game.mp4" }));
    const indexId = src.shared.find((a) => a.kind === "event-index").artifactId;
    assert.equal(ok(await draft(later.call, indexId)).writingGuide, "pack-guided-b");
    assert.ok(writerPrompts.at(-1).includes(RULES));

    const both = await make({ workspaceDir: first.workspaceDir, guides: [guided.guide, other.guide], allowlist: [...guided.allowlist, ...other.allowlist] });
    ok(await both.call("media_source_open", { path: "media/game.mp4" }));
    const sent = writerPrompts.length;
    refused(await draft(both.call, indexId), "writing_guide_ambiguous");
    assert.equal(writerPrompts.length, sent, "no writer call without knowing whose rules apply");
  });
});

describe("media story tools: order is enforced", () => {
  it("a line that failed the check cannot be spoken (unknown_line)", async () => {
    const { call } = await make();
    const p = await prepared(call);
    refused(await call("speech_synthesize", { linesArtifactId: p.checked.linesArtifactId, lineIds: ["line_1", "line_3"] }), "unknown_line");
  });

  it("a timeline naming lines-checked from another run -> artifact_wrong_run", { skip: NO_FFMPEG }, async () => {
    const { call, workspaceDir } = await make();
    const p = await prepared(call);
    const file = join(workspaceDir, "other-lines.json");
    writeFileSync(file, JSON.stringify({ version: 1, indexArtifactId: p.indexId, lines: [{ lineId: "line_1", text: "x", cites: ["ev_1"] }] }));
    const other = await new ArtifactStore({ workspaceDir, runId: "another_run" }).register({ kind: "lines-checked", path: file });
    const t = { ...timelineOf(p), linesArtifactId: other.id };
    refused(await call("story_timeline_build", { timeline: t }), "artifact_wrong_run");
  });

  it("story_render given an event-index id -> artifact_wrong_kind", async () => {
    const { call } = await make();
    const { indexId } = await openAndIndex(call);
    refused(await call("story_render", { timelineArtifactId: indexId }), "artifact_wrong_kind");
  });

  it("the 4th story_check_lines call -> rewrite_limit", async () => {
    const { call } = await make();
    const { indexId } = await openAndIndex(call);
    const lines = [{ text: "Smith hits from deep.", cites: ["ev_1"] }];
    const left = [];
    for (let i = 0; i < 3; i++) left.push(ok(await call("story_check_lines", { indexArtifactId: indexId, lines })).rewritesLeft);
    assert.deepEqual(left, [2, 1, 0]);
    refused(await call("story_check_lines", { indexArtifactId: indexId, lines }), "rewrite_limit");
  });
});

describe("media story tools: what the model is offered", () => {
  it("a kind whose bundle is not allowlisted -> unknown_kind, and no trace of it in the tool list", async () => {
    const { media, call } = await make();
    refused(await call("media_job_start", { skill: SKILL, kind: "secret-kind", input: {} }), "unknown_kind");
    const surface = JSON.stringify(Object.entries(media.tools).map(([name, t]) => ({ name, d: t.description, s: t.inputSchema })));
    assert.ok(!surface.includes("secret-kind"), "unapproved kind leaked into the tool list");
    assert.ok(surface.includes("make-index"), "approved kinds are listed");
    assert.deepEqual(Object.keys(media.tools).sort(), [...MEDIA_TOOL_NAMES].sort());
  });

  it("a kind declaring a tool-made artifact kind (lines-checked) is dropped even when allowlisted", async () => {
    const { media, call } = await make({ kinds: [...APPROVED, "fake-lines"] });
    refused(await call("media_job_start", { skill: SKILL, kind: "fake-lines", input: {} }), "unknown_kind");
    assert.ok(!JSON.stringify(Object.values(media.tools).map((t) => t.description)).includes("fake-lines"));
  });

  it("no tool's JSON Schema has a property named rightsCheck, interpreter or allowlist", async () => {
    const { media } = await make();
    const names = [];
    const walk = (schema) => {
      if (!schema || typeof schema !== "object") return;
      if (schema.properties && typeof schema.properties === "object") {
        for (const [k, v] of Object.entries(schema.properties)) {
          names.push(k);
          walk(v);
        }
      }
      if (schema.items) walk(schema.items);
    };
    for (const t of Object.values(media.tools)) walk(t.inputSchema);
    assert.ok(names.length > 10);
    for (const banned of ["rightsCheck", "interpreter", "interpreters", "allowlist"]) assert.ok(!names.includes(banned), banned);
  });

  it("`sportsclaw media bundle-hash <dir>` prints the bundle hash the allowlist needs", () => {
    const run = spawnSync(process.execPath, [join(repoRoot, "dist/index.js"), "media", "bundle-hash", pack], { encoding: "utf-8", env: process.env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), SHA);
  });

  it("no file under src/media/ names a sport, a model or a look", () => {
    const dir = join(repoRoot, "src/media");
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8");
      assert.ok(!/basketball|nba|jersey|nemotron|magpie/i.test(text), `${f} names a sport, model or look`);
    }
  });
});

describe("media story tools: artifact hand-off to jobs", () => {
  it("x-artifact-kind ids (a string and an array) are checked and handed to the job in input.json's artifacts", async () => {
    const { call, workspaceDir, runId } = await make();
    const p = await prepared(call);
    const job = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { lines: p.checked.linesArtifactId, voices: p.voices } }));
    const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    const store = new ArtifactStore({ workspaceDir, runId });
    const expected = {};
    for (const [id, kind] of [[p.checked.linesArtifactId, "lines-checked"], ...p.voices.map((v) => [v, "voice"])]) {
      const a = await store.require(id, kind);
      expected[id] = { kind, path: a.path, sha256: a.sha256 };
    }
    assert.deepEqual(st.facts.artifacts, expected);
  });

  it("a wrong kind, another run's artifact, or a changed file is refused before the job starts", async () => {
    const { call, workspaceDir } = await make();
    const p = await prepared(call);
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { lines: p.indexId } }), "artifact_wrong_kind");
    const file = join(workspaceDir, "voice.wav");
    writeFileSync(file, "RIFF");
    const other = await new ArtifactStore({ workspaceDir, runId: "another_run" }).register({ kind: "voice", path: file });
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { voices: [p.voices[0], other.id] } }), "artifact_wrong_run");
    const voicePath = JSON.parse(readFileSync(join(workspaceDir, "artifacts", `${p.voices[1]}.json`), "utf8")).artifact.path;
    appendFileSync(voicePath, "tampered");
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { voices: [p.voices[1]] } }), "artifact_changed");
  });
});

describe("media story tools: only the tools make facts, checked lines, voice and timelines", () => {
  /** Registers `doc` as `kind` straight in the store (as a job or another process could), outside the tools. */
  async function planted(workspaceDir, runId, kind, doc, extra = {}) {
    const file = join(workspaceDir, `planted-${n++}.json`);
    writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
    return (await new ArtifactStore({ workspaceDir, runId }).register({ kind, path: file, ...extra })).id;
  }
  const LINES_DOC = (indexId) => ({ version: 1, indexArtifactId: indexId, lines: [{ lineId: "line_1", text: "Smith scores 99.", cites: ["ev_1"] }] });

  it("facts registered outside the tools -> artifact_not_minted at story_draft_lines and story_check_lines", async () => {
    const { call, workspaceDir, runId } = await make();
    const { indexId } = await openAndIndex(call);
    const factsId = await planted(workspaceDir, runId, "facts", { version: 1, facts: [{ factId: "fact_1", toolName: "x", output: "99" }] });
    refused(await call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["ev_1"], factsArtifactId: factsId, brief: "b" }), "artifact_not_minted");
    refused(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: factsId, lines: [{ text: "Smith scores 99.", cites: ["fact_1"] }] }), "artifact_not_minted");
  });

  it("lines-checked registered outside the tools, in this run or shared from an earlier one -> artifact_not_minted at speech and timeline", async () => {
    const { call, workspaceDir, runId } = await make();
    const { src, indexId } = await openAndIndex(call);
    const here = await planted(workspaceDir, runId, "lines-checked", LINES_DOC(indexId));
    const shared = await planted(workspaceDir, "an_earlier_run", "lines-checked", LINES_DOC(indexId), { sourceSha256: src.sha256, shared: true });
    for (const id of [here, shared]) {
      refused(await call("speech_synthesize", { linesArtifactId: id, lineIds: ["line_1"] }), "artifact_not_minted");
      const t = { version: 1, sourceArtifactId: src.sourceArtifactId, linesArtifactId: id, segments: [{ kind: "card", cardSeconds: 2, lineId: "line_1" }] };
      refused(await call("story_timeline_build", { timeline: t }), "artifact_not_minted");
    }
  });

  it("a voice or timeline registered outside the tools -> artifact_not_minted at story_timeline_build and story_render", { skip: NO_FFMPEG }, async () => {
    const { call, workspaceDir, runId } = await make();
    const p = await prepared(call);
    const voice = await planted(workspaceDir, runId, "voice", "RIFF");
    refused(await call("story_timeline_build", { timeline: timelineOf({ ...p, voices: [voice, p.voices[1]] }) }), "artifact_not_minted");
    const built = ok(await call("story_timeline_build", { timeline: timelineOf(p) }));
    const doc = readFileSync(JSON.parse(readFileSync(join(workspaceDir, "artifacts", `${built.timelineArtifactId}.json`), "utf8")).artifact.path, "utf8");
    const timeline = await planted(workspaceDir, runId, "timeline", doc);
    refused(await call("story_render", { timelineArtifactId: timeline }), "artifact_not_minted");
  });
});

describe("media story tools: renderers", () => {
  it("an approved <skill>/<kind> renderer gets { timeline } with captions and every artifact the timeline names", { skip: NO_FFMPEG }, async () => {
    const { call } = await make();
    const p = await prepared(call);
    const built = ok(await call("story_timeline_build", { timeline: timelineOf(p, { lineId: "line_1" }) }));
    const video = ok(await call("story_render", { timelineArtifactId: built.timelineArtifactId, renderer: `${SKILL}/render-video` }));
    assert.match(video.videoArtifactId, /^art_/);
    assert.ok(Math.abs(video.durationSec - 12) < 0.5, `${video.durationSec}`);
    const st = ok(await call("media_job_status", { jobId: video.jobId }));
    assert.deepEqual(st.facts.captions, ["Smith hits from deep.", null]);
    assert.deepEqual(Object.keys(st.facts.artifacts).sort(), [p.src.sourceArtifactId, p.checked.linesArtifactId, ...p.voices].sort());
  });

  it("story_render passes a renderer its own input beside the timeline, checked against its schema and the one-source rule", { skip: NO_FFMPEG }, async () => {
    const { call, workspaceDir } = await make();
    const p = await prepared(call);
    const built = ok(await call("story_timeline_build", { timeline: timelineOf(p, { lineId: "line_1" }) }));
    const render = (input) => call("story_render", { timelineArtifactId: built.timelineArtifactId, renderer: `${SKILL}/render-video`, input });

    const video = ok(await render({ espnEventId: "401", alt: p.src.sourceArtifactId }));
    const st = ok(await call("media_job_status", { jobId: video.jobId }));
    assert.deepEqual(st.facts.input, { espnEventId: "401", alt: p.src.sourceArtifactId });
    assert.deepEqual(st.facts.captions, ["Smith hits from deep.", null]);
    assert.ok(Object.keys(st.facts.artifacts).includes(p.src.sourceArtifactId));

    refused(await render({ timeline: { captions: ["UNCHECKED"] } }), "invalid_input");
    refused(await render({ espnEventId: 401 }), "invalid_input");
    refused(await render({ colour: "red" }), "invalid_input");
    refused(await render("401"), "invalid_input");
    refused(await render({ alt: p.checked.linesArtifactId }), "artifact_wrong_kind");
    writeFileSync(join(workspaceDir, "media", "other.mp4"), "other bytes");
    const other = ok(await call("media_source_open", { path: "media/other.mp4" }));
    refused(await render({ alt: other.sourceArtifactId }), "source_mismatch");
    refused(await call("story_render", { timelineArtifactId: built.timelineArtifactId, input: { espnEventId: "401" } }), "invalid_input");
  });

  it("media_job_start refuses a renderer kind (renderer_only): captions nobody checked never reach a renderer", async () => {
    const { call, workspaceDir } = await make();
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    refused(await call("media_job_start", {
      skill: SKILL, kind: "render-video", input: { timeline: { captions: ["UNCHECKED"] } }, sourceArtifactId: src.sourceArtifactId,
    }), "renderer_only");
    assert.equal(existsSync(join(workspaceDir, "jobs")), false, "no job may start");
  });

  it("a renderer that is not approved, or does not produce video, is refused", { skip: NO_FFMPEG }, async () => {
    const { call } = await make();
    const p = await prepared(call);
    const built = ok(await call("story_timeline_build", { timeline: timelineOf(p) }));
    refused(await call("story_render", { timelineArtifactId: built.timelineArtifactId, renderer: `${SKILL}/secret-kind` }), "unknown_kind");
    refused(await call("story_render", { timelineArtifactId: built.timelineArtifactId, renderer: `${SKILL}/hand-off` }), "renderer_invalid");
  });

  it("the plain renderer needs a clearance unless the operator turned the check off", { skip: NO_FFMPEG }, async () => {
    const { call } = await make({ kinds: [], config: { clearances: [] } });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const t = { version: 1, sourceArtifactId: src.sourceArtifactId, segments: [{ kind: "clip", startSec: 1, endSec: 3 }] };
    const built = ok(await call("story_timeline_build", { timeline: t }));
    refused(await call("story_render", { timelineArtifactId: built.timelineArtifactId }), "rights_required");

    const off = await make({ kinds: [], config: { rightsCheck: "off", clearances: [] } });
    const src2 = ok(await off.call("media_source_open", { path: "media/game.mp4" }));
    const built2 = ok(await off.call("story_timeline_build", { timeline: { ...t, sourceArtifactId: src2.sourceArtifactId } }));
    const video = ok(await off.call("story_render", { timelineArtifactId: built2.timelineArtifactId }));
    assert.equal(video.rightsCheck, "off (operator)");
  });
});

describe("media story tools: footage clearance comes from the operator or the app, never the model", () => {
  const indexJob = (call, sourceArtifactId) => call("media_job_start", { skill: SKILL, kind: "make-index", input: { events: EVENTS }, sourceArtifactId });

  it("rights in media_source_open's input are refused, and its schema has no rights property", async () => {
    const { media, call } = await make({ config: { clearances: [] } });
    refused(await call("media_source_open", { path: "media/game.mp4", rights: RIGHTS }), "unknown_field");
    assert.deepEqual(Object.keys(media.tools.media_source_open.inputSchema.properties), ["path"]);
    assert.equal(media.tools.media_source_open.inputSchema.additionalProperties, false);
  });

  it("require + an operator clearance for the source's sha256: the job runs and its record carries the authorization", async () => {
    const { call } = await make();
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const job = ok(await indexJob(call, src.sourceArtifactId));
    const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    assert.deepEqual(st.rights, { rightsHolder: "League", licenseRef: "L-1" });
    assert.equal(st.rightsCheck, undefined);
  });

  it("require + a clearance for another sha256 -> rights_required naming the operator", async () => {
    const { call } = await make({ config: { clearances: [{ ...RIGHTS, sourceSha256: "a".repeat(64) }, { ...RIGHTS, clearedForClipping: false, sourceSha256: SOURCE_SHA }] } });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const r = await indexJob(call, src.sourceArtifactId);
    refused(r, "rights_required");
    assert.match(r.message, /operator config/);
    assert.match(r.message, /not from the model/);
  });

  it("a source annotation must name the job's own source (source_mismatch), under require and off", async () => {
    for (const rightsCheck of ["require", "off"]) {
      const { call, workspaceDir } = await make({ kinds: [...APPROVED, "source-hand-off"], config: { rightsCheck } });
      writeFileSync(join(workspaceDir, "media", "other.mp4"), "other uncleared bytes");
      const x = ok(await call("media_source_open", { path: "media/game.mp4" }));
      const y = ok(await call("media_source_open", { path: "media/other.mp4" }));
      const start = (input, sourceArtifactId) => call("media_job_start", { skill: SKILL, kind: "source-hand-off", input, ...(sourceArtifactId ? { sourceArtifactId } : {}) });
      const r = await start({ clip: y.sourceArtifactId }, x.sourceArtifactId);
      refused(r, "source_mismatch");
      refused(await start({ clip: x.sourceArtifactId }), "source_mismatch");
      assert.equal(existsSync(join(workspaceDir, "jobs")), false, `no job may start (${rightsCheck})`);
      const job = ok(await start({ clip: x.sourceArtifactId }, x.sourceArtifactId));
      const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
      assert.equal(st.state, "succeeded", st.error);
      assert.deepEqual(Object.keys(st.facts.artifacts), [x.sourceArtifactId]);
    }
  });

  it("under require, a video or subject-tracks shared from an earlier run needs a clearance for its source (rights_required)", async () => {
    for (const [kind, key] of [["subject-tracks", "tracks"], ["video", "video"]]) {
      const workspaceDir = newWorkspace();
      const file = join(workspaceDir, `earlier-${kind}`);
      writeFileSync(file, "pixels of the game");
      const earlier = await new ArtifactStore({ workspaceDir, runId: "an_earlier_run" }).register({ kind, path: file, sourceSha256: SOURCE_SHA, shared: true });
      const use = async (over) => {
        const { call } = await make({ workspaceDir, ...over });
        ok(await call("media_source_open", { path: "media/game.mp4" }));
        return call("media_job_start", { skill: SKILL, kind: "hand-off", input: { [key]: earlier.id } });
      };
      refused(await use({ config: { clearances: [] } }), "rights_required");
      ok(await use({}));
      ok(await use({ config: { rightsCheck: "off", clearances: [] } }));
    }
  });

  it("off: no clearance is needed and the record says off (operator)", async () => {
    const { call } = await make({ config: { rightsCheck: "off", clearances: [] } });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const st = ok(await call("media_job_status", { jobId: ok(await indexJob(call, src.sourceArtifactId)).jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    assert.equal(st.rightsCheck, "off (operator)");
    assert.equal(st.rights, undefined);
  });

  it("malformed clearances are a configuration error, not a silent pass", async () => {
    await assert.rejects(make({ config: { clearances: [{ ...RIGHTS, sourceSha256: "ABC" }] } }), /sourceSha256/);
    await assert.rejects(make({ clearances: [{ ...RIGHTS, sourceSha256: SOURCE_SHA, extra: 1 }] }), /unknown field/);
    assert.throws(() => new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir: newWorkspace(), clearances: [{ sourceSha256: SOURCE_SHA }] } }), /rightsHolder/);
  });

  it("a malformed media.jobEnv is a configuration error at construction", () => {
    for (const jobEnv of ["HOME", ["home"], ["HOME", 1], ["A B"]]) {
      assert.throws(() => new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir: newWorkspace(), jobEnv } }), /media\.jobEnv/);
    }
    new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir: newWorkspace(), jobEnv: ["HOME", "CUDA_VISIBLE_DEVICES"] } });
  });
});

describe("media story tools: timelines", () => {
  it("media_find_events rows carry the play's type and where it is in the video", async () => {
    const { call } = await make();
    const { indexId } = await openAndIndex(call);
    const found = ok(await call("media_find_events", { indexArtifactId: indexId, type: "2PT" }));
    assert.deepEqual(found.events, [{
      eventId: "ev_2", period: 1, clock: "0:50", label: "Jones layup", people: ["Bea Jones"], type: "2pt", videoSec: 8, startSec: 6, endSec: 10,
    }]);
  });

  it("media_find_events filters by game clock (clockMinSec, clockMaxSec), and its description says how to ask for the end of a period", async () => {
    const { call, media } = await make();
    const { indexId } = await openAndIndex(call); // ev_1 at 0:30, ev_2 at 0:50, both in period 1
    const found = async (q) => ok(await call("media_find_events", { indexArtifactId: indexId, ...q })).events.map((e) => e.eventId);
    assert.deepEqual(await found({ period: 1, clockMaxSec: 40 }), ["ev_1"]);
    assert.deepEqual(await found({ clockMinSec: 40 }), ["ev_2"]);
    assert.deepEqual(await found({ clockMinSec: 30, clockMaxSec: 50 }), ["ev_1", "ev_2"]);
    for (const bad of [{ clockMaxSec: "5:00" }, { clockMinSec: -1 }, { clockMaxSec: Infinity }]) {
      refused(await call("media_find_events", { indexArtifactId: indexId, ...bad }), "invalid_input");
    }
    const tool = media.tools.media_find_events;
    assert.equal(tool.inputSchema.properties.clockMinSec.type, "number");
    assert.equal(tool.inputSchema.properties.clockMaxSec.type, "number");
    assert.match(tool.description, /clockMaxSec/);
    assert.match(tool.description, /final five minutes/);
  });

  it("media_find_events says how many plays matched before limit cut the list", async () => {
    const { call } = await make();
    const { indexId } = await openAndIndex(call); // two plays
    const cut = ok(await call("media_find_events", { indexArtifactId: indexId, limit: 1 }));
    assert.deepEqual(cut.events.map((e) => e.eventId), ["ev_1"]);
    assert.equal(cut.total, 2);
    const all = ok(await call("media_find_events", { indexArtifactId: indexId }));
    assert.equal(all.events.length, 2);
    assert.equal(all.total, 2);
  });

  it("an empty media_find_events result lists the index's types, sorted; a result with plays does not", async () => {
    const { call, media } = await make();
    const { indexId } = await openAndIndex(call); // types 3pt and 2pt
    const none = ok(await call("media_find_events", { indexArtifactId: indexId, type: "Basket" }));
    assert.deepEqual(none, { events: [], total: 0, types: ["2pt", "3pt"] });
    const some = ok(await call("media_find_events", { indexArtifactId: indexId, type: "3pt" }));
    assert.equal(some.events.length, 1);
    assert.equal(some.total, 1);
    assert.equal("types" in some, false);
    const tool = media.tools.media_find_events;
    assert.match(tool.description, /types/);
    assert.match(tool.description, /total/);
  });

  it("media_find_events rows list the shared artifacts whose facts list the play: newest per kind and facts key, none without facts", async () => {
    const { call, media, workspaceDir } = await make();
    const { indexId } = await openAndIndex(call);
    const share = async (kind, facts, sourceSha256 = SOURCE_SHA) => {
      const file = join(workspaceDir, `prep-${n++}`);
      writeFileSync(file, "prepared");
      return (await new ArtifactStore({ workspaceDir, runId: "an_earlier_run" }).register({
        kind, path: file, sourceSha256, shared: true, ...(facts ? { facts } : {}),
      })).id;
    };
    const oldTracks = await share("subject-tracks", { eventIds: ["ev_1", "ev_2"] });
    const tracks = await share("subject-tracks", { eventIds: ["ev_1"], people: 3 });
    const ball = await share("subject-tracks", { ballEventIds: ["ev_1"] });
    const identity = await share("subject-identity", { eventIds: ["ev_1", "ev_9"], named: ["ev_1"] });
    await share("subject-tracks"); // no facts: lists nothing
    await share("subject-tracks", { eventIds: "ev_2", other: [1, 2] }); // not lists of strings
    await share("subject-tracks", { eventIds: ["ev_2"] }, "f".repeat(64)); // another source
    const rows = ok(await call("media_find_events", { indexArtifactId: indexId })).events;
    const byId = Object.fromEntries(rows.map((r) => [r.eventId, r.prepared]));
    assert.deepEqual(byId.ev_1, [
      { artifactId: identity, kind: "subject-identity", as: "eventIds" },
      { artifactId: identity, kind: "subject-identity", as: "named" },
      { artifactId: ball, kind: "subject-tracks", as: "ballEventIds" },
      { artifactId: tracks, kind: "subject-tracks", as: "eventIds" },
    ]);
    assert.deepEqual(byId.ev_2, [{ artifactId: oldTracks, kind: "subject-tracks", as: "eventIds" }]);
    assert.match(media.tools.media_find_events.description, /prepared/);
  });

  it("a clip may name only its eventId: the window comes from the index its lines were checked against, and the renderer gets it", { skip: NO_FFMPEG }, async () => {
    const { call, workspaceDir } = await make();
    const p = await prepared(call);
    const t = {
      version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId: p.checked.linesArtifactId,
      segments: [{ kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: p.voices[0] }, { kind: "clip", eventId: "ev_2", startSec: 5, endSec: 9 }],
    };
    const built = ok(await call("story_timeline_build", { timeline: t }));
    const doc = JSON.parse(readFileSync(JSON.parse(readFileSync(join(workspaceDir, "artifacts", `${built.timelineArtifactId}.json`), "utf8")).artifact.path, "utf8"));
    assert.deepEqual(doc.segments.map((s) => [s.eventId, s.startSec, s.endSec]), [["ev_1", 1, 5], ["ev_2", 5, 9]]);
    const video = ok(await call("story_render", { timelineArtifactId: built.timelineArtifactId, renderer: `${SKILL}/render-video` }));
    const st = ok(await call("media_job_status", { jobId: video.jobId }));
    assert.deepEqual(st.facts.segments.map((s) => [s.eventId, s.startSec, s.endSec]), [["ev_1", 1, 5], ["ev_2", 5, 9]]);
  });

  it("a clip's caption must be a checked line that cites its play (caption_not_event); a line citing only facts may go on any clip", { skip: NO_FFMPEG }, async () => {
    const { call, media } = await make();
    const p = await prepared(call); // line_1 cites ev_1, line_2 cites fact_1
    const t = (seg) => ({ version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId: p.checked.linesArtifactId, segments: [seg] });
    const wrong = await call("story_timeline_build", { timeline: t({ kind: "clip", eventId: "ev_2", lineId: "line_1", voiceArtifactId: p.voices[0] }) });
    refused(wrong, "caption_not_event");
    assert.match(wrong.message, /line_1 cites ev_1, not this clip's ev_2/);
    assert.equal(media.steps.at(-1).refused, "caption_not_event");
    ok(await call("story_timeline_build", { timeline: t({ kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: p.voices[0] }) }));
    ok(await call("story_timeline_build", { timeline: t({ kind: "clip", eventId: "ev_2", lineId: "line_2", voiceArtifactId: p.voices[1] }) }));
  });

  it("a clip window away from its event -> clip_not_event; an event not in the index -> unknown_event", { skip: NO_FFMPEG }, async () => {
    const { call } = await make();
    const p = await prepared(call);
    const t = (seg) => ({ version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId: p.checked.linesArtifactId, segments: [seg] });
    refused(await call("story_timeline_build", { timeline: t({ kind: "clip", eventId: "ev_1", startSec: 8, endSec: 11 }) }), "clip_not_event");
    refused(await call("story_timeline_build", { timeline: t({ kind: "clip", eventId: "ev_404" }) }), "unknown_event");
  });

  it("captions come from the exact lines-checked artifact the timeline names", { skip: NO_FFMPEG }, async () => {
    const { call } = await make();
    const { src, indexId } = await openAndIndex(call);
    const a = ok(await call("story_check_lines", { indexArtifactId: indexId, lines: [WRITER_LINES[0]] }));
    const b = ok(await call("story_check_lines", { indexArtifactId: indexId, lines: [WRITER_LINES[0], { text: "Jones scores.", cites: ["ev_2"] }] }));
    assert.equal(b.passed.length, 2);
    const t = { version: 1, sourceArtifactId: src.sourceArtifactId, linesArtifactId: a.linesArtifactId, segments: [{ kind: "clip", startSec: 1, endSec: 3, lineId: "line_2" }] };
    refused(await call("story_timeline_build", { timeline: t }), "unknown_line");
  });

  it("a source whose duration cannot be probed cannot be timed (source_duration_unknown)", async () => {
    const { call, workspaceDir } = await make();
    writeFileSync(join(workspaceDir, "media", "notes.mp4"), "plain text");
    const src = ok(await call("media_source_open", { path: "media/notes.mp4" }));
    assert.equal(src.durationSec, null);
    const t = { version: 1, sourceArtifactId: src.sourceArtifactId, segments: [{ kind: "card", cardSeconds: 2 }] };
    refused(await call("story_timeline_build", { timeline: t }), "source_duration_unknown");
  });
});

describe("media story tools: a voiced story has a voice", { skip: NO_FFMPEG }, () => {
  /** Index and checked lines (line_1 cites ev_1, line_2 cites fact_1); nothing spoken yet. */
  async function checkedOnly(call) {
    const { src, indexId } = await openAndIndex(call);
    const facts = ok(await call("story_facts_collect"));
    const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: facts.factsArtifactId, lines: WRITER_LINES }));
    return { src, checked };
  }
  /** Two captioned segments (voiced when a voice id is given) and a clip with no caption. */
  const story = (p, voices = []) => ({
    timeline: {
      version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId: p.checked.linesArtifactId,
      segments: [
        { kind: "clip", eventId: "ev_1", lineId: "line_1", ...(voices[0] ? { voiceArtifactId: voices[0] } : {}) },
        { kind: "card", cardSeconds: 2, lineId: "line_2", ...(voices[1] ? { voiceArtifactId: voices[1] } : {}) },
        { kind: "clip", startSec: 6, endSec: 9 },
      ],
    },
  });
  const speak = (call, p, lineIds) => call("speech_synthesize", { linesArtifactId: p.checked.linesArtifactId, lineIds });

  /** A speech service (openai format) that fails with 503 while `down` is true, else answers a short WAV. */
  async function speechService() {
    const wav = Buffer.alloc(44 + 1600);
    wav.write("RIFF", 0); wav.writeUInt32LE(36 + 1600, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(1600, 40);
    // failAt: the call number (1-based), or the numbers, that fail even while the service is up.
    const service = { down: true, calls: 0, failAt: 0 };
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (service.down || [].concat(service.failAt).includes(++service.calls)) {
          res.statusCode = 503;
          res.end("unavailable");
        } else {
          res.setHeader("content-type", "audio/wav");
          res.end(wav);
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposers.push(() => new Promise((resolve) => server.close(resolve)));
    service.inference = { ...INFERENCE, speech: { route: "nim", format: "openai", model: "tts", voice: "v", baseUrl: `http://127.0.0.1:${server.address().port}/v1` } };
    return service;
  }

  it("with speech configured, a captioned segment with no voiceArtifactId -> voice_missing, naming the segments and their lines", async () => {
    const { call, media } = await make();
    const p = await checkedOnly(call);

    // The agent never called speech_synthesize.
    const silent = await call("story_timeline_build", story(p));
    refused(silent, "voice_missing");
    assert.match(silent.message, /segment 0 \(line_1\), segment 1 \(line_2\)/);
    assert.match(silent.message, /speech_synthesize/);
    assert.equal(media.steps.at(-1).refused, "voice_missing");

    // A refused speech call (the agent's mistake, not the service's) excuses nothing.
    refused(await speak(call, p, ["line_9"]), "unknown_line");
    refused(await call("story_timeline_build", story(p)), "voice_missing");

    const one = ok(await speak(call, p, ["line_1"])).voices[0].voiceArtifactId;
    const half = await call("story_timeline_build", story(p, [one]));
    refused(half, "voice_missing");
    assert.match(half.message, /segment 1 \(line_2\)/);
    assert.doesNotMatch(half.message, /line_1/);

    const two = ok(await speak(call, p, ["line_2"])).voices[0].voiceArtifactId;
    ok(await call("story_timeline_build", story(p, [one, two])));
  });

  it("without inference.speech a captioned timeline needs no voice, as before", async () => {
    const { call } = await make({ inference: { roles: INFERENCE.roles } });
    const p = await checkedOnly(call);
    ok(await call("story_timeline_build", story(p)));
  });

  it("a line whose speech_synthesize call failed in this run may go without a voice; a line never tried may not", async () => {
    const service = await speechService();
    const { call } = await make({ inference: service.inference });
    const p = await checkedOnly(call);

    refused(await speak(call, p, ["line_1"]), "speech_failed");
    const untried = await call("story_timeline_build", story(p));
    refused(untried, "voice_missing");
    assert.match(untried.message, /segment 1 \(line_2\)/);
    assert.doesNotMatch(untried.message, /line_1/);

    refused(await speak(call, p, ["line_1", "line_2"]), "speech_failed");
    ok(await call("story_timeline_build", story(p)));
  });

  it("once speech works for a line, its voice is required again", async () => {
    const service = await speechService();
    const { call } = await make({ inference: service.inference });
    const p = await checkedOnly(call);
    refused(await speak(call, p, ["line_1", "line_2"]), "speech_failed");

    service.down = false;
    const voices = ok(await speak(call, p, ["line_1", "line_2"])).voices.map((v) => v.voiceArtifactId);
    // No longer excused: the voices made are filled in (a captioned segment never goes silent by omission).
    ok(await call("story_timeline_build", story(p)));
    ok(await call("story_timeline_build", story(p, voices)));
  });

  it("after two lines fail in one call, the rest are not tried", async () => {
    const service = await speechService();
    service.down = false;
    service.failAt = [2, 3];
    const { call } = await make({ inference: service.inference });
    const { indexId } = await openAndIndex(call);
    const facts = ok(await call("story_facts_collect"));
    const lines = [WRITER_LINES[0], WRITER_LINES[2], { text: "Jones scores.", cites: ["ev_2"] }, { text: "Jones scores again.", cites: ["ev_2"] }];
    const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: facts.factsArtifactId, lines }));
    assert.equal(checked.passed.length, 4);

    const r = ok(await call("speech_synthesize", { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1", "line_2", "line_3", "line_4"] }));
    assert.deepEqual(r.voices.map((v) => v.lineId), ["line_1"]);
    assert.deepEqual(r.failed.map((f) => [f.lineId, f.code]), [["line_2", "provider_error"], ["line_3", "provider_error"], ["line_4", "not_tried"]]);
    assert.equal(service.calls, 3); // the service was down, not one line: line 4 would have waited out its timeout too
  });

  it("a speech failure on line 3 keeps the voices of lines 1 and 2", async () => {
    const service = await speechService();
    service.down = false;
    service.failAt = 3;
    const { call, media } = await make({ inference: service.inference });
    const { src, indexId } = await openAndIndex(call);
    const facts = ok(await call("story_facts_collect"));
    const lines = [WRITER_LINES[0], WRITER_LINES[2], { text: "Jones scores.", cites: ["ev_2"] }];
    const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, factsArtifactId: facts.factsArtifactId, lines }));
    assert.equal(checked.passed.length, 3);

    const r = ok(await call("speech_synthesize", { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1", "line_2", "line_3"] }));
    assert.deepEqual(r.voices.map((v) => v.lineId), ["line_1", "line_2"]);
    assert.deepEqual(r.failed, [{ lineId: "line_3", error_code: "speech_failed", code: "provider_error" }]);
    assert.deepEqual(media.steps.at(-1).artifactIds, r.voices.map((v) => v.voiceArtifactId));

    // The kept voices fit their lines; the failed line may go without one, as before.
    const [one, two] = r.voices.map((v) => v.voiceArtifactId);
    ok(await call("story_timeline_build", { timeline: {
      version: 1, sourceArtifactId: src.sourceArtifactId, linesArtifactId: checked.linesArtifactId,
      segments: [
        { kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: one },
        { kind: "card", cardSeconds: 2, lineId: "line_2", voiceArtifactId: two },
        { kind: "clip", eventId: "ev_2", lineId: "line_3" },
      ],
    } }));
  });
});

describe("media story tools: a clip carries its own line's voice", { skip: NO_FFMPEG }, () => {
  const timelineDoc = (workspaceDir, id) =>
    JSON.parse(readFileSync(JSON.parse(readFileSync(join(workspaceDir, "artifacts", `${id}.json`), "utf8")).artifact.path, "utf8"));
  const one = (p, linesArtifactId, seg) => ({ timeline: { version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId, segments: [seg] } });

  it("story_timeline_build refuses a voice spoken for another line (voice_not_line)", async () => {
    const { call, media } = await make();
    const p = await prepared(call); // voices[0] says line_1, voices[1] says line_2
    const r = await call("story_timeline_build", one(p, p.checked.linesArtifactId, { kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: p.voices[1] }));
    refused(r, "voice_not_line");
    assert.match(r.message, /Segment 0 \(line_1\)/);
    assert.ok(r.message.includes(p.voices[1]), r.message);
    assert.ok(r.message.includes(`line_1's voice is ${p.voices[0]}`), r.message);
    assert.equal(media.steps.at(-1).refused, "voice_not_line");
    ok(await call("story_timeline_build", one(p, p.checked.linesArtifactId, { kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: p.voices[0] })));
  });

  it("a voice made before the lines were checked again still fits the same text", async () => {
    const { call } = await make();
    const p = await prepared(call); // line_2 is "Smith finished with 38 points.", spoken as voices[1]
    // Checked again with only that line: it is renumbered line_1.
    const again = ok(await call("story_check_lines", { indexArtifactId: p.indexId, factsArtifactId: p.facts.factsArtifactId, lines: [WRITER_LINES[2]] }));
    assert.deepEqual(again.passed, [{ lineId: "line_1", text: WRITER_LINES[2].text }]);
    ok(await call("story_timeline_build", one(p, again.linesArtifactId, { kind: "card", cardSeconds: 2, lineId: "line_1", voiceArtifactId: p.voices[1] })));
    // The voice the old line_1 had says other words.
    refused(await call("story_timeline_build", one(p, again.linesArtifactId, { kind: "card", cardSeconds: 2, lineId: "line_1", voiceArtifactId: p.voices[0] })), "voice_not_line");
  });

  it("a clip with a line and no voice gets that line's voice", async () => {
    const { call, workspaceDir } = await make();
    const p = await prepared(call);
    const built = ok(await call("story_timeline_build", one(p, p.checked.linesArtifactId, { kind: "clip", eventId: "ev_1", lineId: "line_1" })));
    assert.equal(timelineDoc(workspaceDir, built.timelineArtifactId).segments[0].voiceArtifactId, p.voices[0]);
  });

  it("two clips of the same play -> clip_repeats", async () => {
    const { call } = await make();
    const p = await prepared(call);
    const t = {
      version: 1, sourceArtifactId: p.src.sourceArtifactId, linesArtifactId: p.checked.linesArtifactId,
      segments: [{ kind: "clip", eventId: "ev_1", lineId: "line_1", voiceArtifactId: p.voices[0] }, { kind: "clip", eventId: "ev_2" }, { kind: "clip", eventId: "ev_1" }],
    };
    const r = await call("story_timeline_build", { timeline: t });
    refused(r, "clip_repeats");
    assert.match(r.message, /Segments 0 and 2/);
  });
});

describe("media story tools: event index", () => {
  it("an index for another source, or with fields the index shape does not have -> bad_index", async () => {
    for (const mode of ["bad-sha", "extra-field"]) {
      const { call } = await make();
      const { indexId } = await openAndIndex(call, mode);
      refused(await call("media_find_events", { indexArtifactId: indexId }), "bad_index");
    }
  });

  it("an event may carry numbers (at most 8 finite numbers) a line citing it may say; anything else there -> bad_index", async () => {
    const index = async (numbers) => {
      const { call } = await make();
      const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
      const events = [{ ...EVENTS[0], label: "Smith 3PT jump shot (A 32, B 21)", numbers }, EVENTS[1]];
      const job = ok(await call("media_job_start", { skill: SKILL, kind: "make-index", input: { events }, sourceArtifactId: src.sourceArtifactId }));
      const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
      return { call, indexId: st.artifacts[0].artifactId };
    };
    const good = await index([11]);
    ok(await good.call("media_find_events", { indexArtifactId: good.indexId }));
    const lead = ok(await good.call("story_check_lines", { indexArtifactId: good.indexId, lines: [{ text: "Smith's side leads by eleven.", cites: ["ev_1"] }] }));
    assert.equal(lead.verdicts[0].ok, true, JSON.stringify(lead.verdicts));
    for (const numbers of [["11"], [1, 2, 3, 4, 5, 6, 7, 8, 9], 11, null]) {
      const bad = await index(numbers);
      refused(await bad.call("media_find_events", { indexArtifactId: bad.indexId }), "bad_index");
    }
  });
});

describe("media story tools: facts and checks", () => {
  it("only data tools and media.factTools count as facts; host and MCP tools do not", async () => {
    const results = [
      { toolName: "stats_get_player", toolCallId: "c1", input: {}, output: "38", isError: false },
      { toolName: "host_scores", toolCallId: "c2", input: {}, output: "41", isError: false },
      { toolName: "mcp__pod__stats", toolCallId: "c3", input: {}, output: "44", isError: false },
    ];
    const plain = await make({ results });
    assert.deepEqual(ok(await plain.call("story_facts_collect")).facts.map((f) => f.toolName), ["stats_get_player"]);
    const listed = await make({ results, config: { factTools: ["host_scores"] } });
    assert.deepEqual(ok(await listed.call("story_facts_collect")).facts.map((f) => f.toolName), ["stats_get_player", "host_scores"]);
  });

  it("without an approved check-lines kind for the index's skill, only the built-in checks run", async () => {
    const { call } = await make({ kinds: ["make-index"] });
    const { indexId } = await openAndIndex(call);
    const checked = ok(await call("story_check_lines", { indexArtifactId: indexId, lines: [WRITER_LINES[1]] }));
    assert.deepEqual(checked.verdicts, [{ text: WRITER_LINES[1].text, ok: true, reasons: [] }]);
  });

  it("the check result and its step record which checker ran: the skill's kind or built-in", async () => {
    const withSkill = await make();
    const a = await openAndIndex(withSkill.call);
    const r1 = ok(await withSkill.call("story_check_lines", { indexArtifactId: a.indexId, lines: [WRITER_LINES[0]] }));
    assert.equal(r1.checker, `${SKILL}/check-lines`);
    assert.equal(withSkill.media.steps.at(-1).checker, `${SKILL}/check-lines`);

    const builtIn = await make({ kinds: ["make-index"] });
    const b = await openAndIndex(builtIn.call);
    const r2 = ok(await builtIn.call("story_check_lines", { indexArtifactId: b.indexId, lines: [WRITER_LINES[0]] }));
    assert.equal(r2.checker, "built-in");
    assert.equal(builtIn.media.steps.at(-1).checker, "built-in");
  });
});

describe("media story tools: an id the model wrote into a line's text", () => {
  // As on 27 Nov 2026: the model put the cited id into the text, and its digits failed unsupported_number.
  const ID = "ev_401705451338";
  const GREEN = { eventId: ID, actionId: "401705451338", period: 2, clockSec: 100, label: "Green layup", type: "2pt", people: ["Dee Green"], videoSec: 10, startSec: 8, endSec: 12 };
  /** An index holding EVENTS and an event whose id has a long number in it. */
  async function indexWithLongId(call) {
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const job = ok(await call("media_job_start", { skill: SKILL, kind: "make-index", input: { events: [...EVENTS, GREEN] }, sourceArtifactId: src.sourceArtifactId }));
    const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    return { src, indexId: st.artifacts.find((a) => a.kind === "event-index").artifactId };
  }
  const linesDoc = (workspaceDir, id) =>
    JSON.parse(readFileSync(JSON.parse(readFileSync(join(workspaceDir, "artifacts", `${id}.json`), "utf8")).artifact.path, "utf8"));
  const check = (call, indexId, lines) => call("story_check_lines", { indexArtifactId: indexId, lines });

  it("a line ending [<its cited id>] passes as the line without it does, and the id is gone from passed, verdicts and lines-checked", async () => {
    const { call, workspaceDir } = await make();
    const { indexId } = await indexWithLongId(call);
    const plain = "Green scores on the layup.";
    const without = ok(await check(call, indexId, [{ text: plain, cites: [ID] }]));
    assert.deepEqual(without.verdicts, [{ text: plain, ok: true, reasons: [] }]);
    const withId = ok(await check(call, indexId, [{ text: `${plain} [${ID}]`, cites: [ID] }]));
    assert.deepEqual(withId.verdicts, [{ text: plain, ok: true, reasons: [] }]);
    assert.deepEqual(withId.passed, [{ lineId: "line_1", text: plain }]);
    assert.deepEqual(linesDoc(workspaceDir, withId.linesArtifactId).lines, [{ text: plain, cites: [ID], lineId: "line_1" }]);
  });

  it("(id), [id, id], [ id id ] and a group mid-text are taken out too", async () => {
    const { call } = await make();
    const { indexId } = await indexWithLongId(call);
    const r = ok(await check(call, indexId, [
      { text: `Green scores on the layup (${ID}).`, cites: [ID] },
      { text: `Smith hits from deep, then Green scores. [ev_1, ${ID}]`, cites: ["ev_1", ID] },
      { text: `Smith [ ev_1 ${ID} ] hits from deep , Green answers !`, cites: ["ev_1", ID] },
    ]));
    assert.deepEqual(r.passed.map((l) => l.text), [
      "Green scores on the layup.",
      "Smith hits from deep, then Green scores.",
      "Smith hits from deep, Green answers!",
    ]);
    assert.deepEqual(r.verdicts.map((v) => v.ok), [true, true, true]);
  });

  it("a bracket holding a word, or an id the line does not cite, stays in the text", async () => {
    const { call } = await make({ kinds: ["make-index"] });
    const { indexId } = await indexWithLongId(call);
    const texts = ["Smith hits from deep [again].", "Smith hits from deep. [ev_2]", "Smith hits from deep (ev_1, wow)."];
    const r = ok(await check(call, indexId, texts.map((text) => ({ text, cites: ["ev_1"] }))));
    assert.deepEqual(r.verdicts.map((v) => v.text), texts);
    const uncited = await check(call, indexId, [{ text: `Green scores. [${ID}]`, cites: ["ev_1"] }]);
    assert.equal(ok(uncited).verdicts[0].text, `Green scores. [${ID}]`);
    assert.deepEqual(uncited.verdicts[0].reasons, ["unsupported_number"]);
  });

  it("a text that is only an id group -> invalid_input", async () => {
    const { call } = await make();
    const { indexId } = await indexWithLongId(call);
    refused(await check(call, indexId, [{ text: `[${ID}]`, cites: [ID] }]), "invalid_input");
    refused(await check(call, indexId, [{ text: ` (ev_1, ${ID}) `, cites: ["ev_1", ID] }]), "invalid_input");
  });

  it("a voice made for the checked line still matches it in story_timeline_build", { skip: NO_FFMPEG }, async () => {
    const { call } = await make();
    const { src, indexId } = await indexWithLongId(call);
    const first = ok(await check(call, indexId, [{ text: `Green scores on the layup. [${ID}]`, cites: [ID] }]));
    const voice = ok(await call("speech_synthesize", { linesArtifactId: first.linesArtifactId, lineIds: ["line_1"] })).voices[0].voiceArtifactId;
    const timeline = (linesArtifactId) => ({ timeline: {
      version: 1, sourceArtifactId: src.sourceArtifactId, linesArtifactId,
      segments: [{ kind: "clip", eventId: ID, lineId: "line_1", voiceArtifactId: voice }],
    } });
    ok(await call("story_timeline_build", timeline(first.linesArtifactId)));
    // The same words checked again without the id: the voice fits them.
    const again = ok(await check(call, indexId, [{ text: "Green scores on the layup.", cites: [ID] }]));
    ok(await call("story_timeline_build", timeline(again.linesArtifactId)));
  });
});

describe("media story tools: errors the model sees", () => {
  const KEY = "sk-live-0123456789abcdefSECRET";
  /** A provider that fails every call and echoes a key in its error body. */
  async function leakyServer() {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposers.push(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  }

  it("a failed writer call -> model_call_failed with the router's code, never the provider's text", async () => {
    const baseUrl = await leakyServer();
    const { call } = await make({ inference: { roles: { writer: { route: "nim", model: "writer", baseUrl } } } });
    const { indexId } = await openAndIndex(call);
    const r = await call("story_draft_lines", { indexArtifactId: indexId, eventIds: ["ev_1"], brief: "b" });
    refused(r, "model_call_failed");
    assert.equal(r.code, "auth");
    assert.ok(!JSON.stringify(r).includes("sk-live"), JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes("127.0.0.1"), JSON.stringify(r));
  });

  it("a failed speech call -> speech_failed with its code only", async () => {
    const baseUrl = await leakyServer();
    const { call } = await make({ inference: { ...INFERENCE, speech: { route: "nim", format: "openai", model: "tts", voice: "v", baseUrl } } });
    const p = await openAndIndex(call);
    const checked = ok(await call("story_check_lines", { indexArtifactId: p.indexId, lines: [WRITER_LINES[0]] }));
    const r = await call("speech_synthesize", { linesArtifactId: checked.linesArtifactId, lineIds: ["line_1"] });
    refused(r, "speech_failed");
    assert.ok(!JSON.stringify(r).includes("sk-live"), JSON.stringify(r));
  });

  it("any other error -> failed with a generic message: no absolute path reaches the model", async () => {
    const { call, workspaceDir } = await make();
    writeFileSync(join(workspaceDir, "story"), "a file where the tools' directory should be");
    const r = await call("story_facts_collect");
    refused(r, "failed");
    assert.ok(!r.message.includes(workspaceDir) && !r.message.includes(tmp), r.message);
  });

  it("a job's error and facts reach the model capped (2 KiB, 8 KiB) with truncated: true, and without absolute paths", async () => {
    const { call } = await make();
    const big = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { pad: 20000 } }));
    const st = ok(await call("media_job_status", { jobId: big.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    assert.equal(st.truncated, true);
    // Over the cap, facts become the first 8 KiB of their JSON.
    assert.equal(typeof st.facts, "string");
    assert.equal(st.facts.length, 8 * 1024);

    const failing = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { fail: 5000 } }));
    const st2 = ok(await call("media_job_status", { jobId: failing.jobId, waitSec: 30 }));
    assert.equal(st2.state, "failed");
    assert.equal(st2.truncated, true);
    assert.ok(st2.error.length <= 2 * 1024, `${st2.error.length}`);
    assert.ok(!st2.error.includes("/Users/someone"), st2.error);

    const small = ok(await call("media_job_status", { jobId: ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: {} })).jobId, waitSec: 30 }));
    assert.equal(small.truncated, undefined);
  });
});

describe("media story tools: jobs and sources", () => {
  it("media_job_status caps waitSec at 60 s, and a negative wait returns at once", async () => {
    const { call } = await make();
    const job = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { sleep: 1 } }));
    assert.equal(ok(await call("media_job_status", { jobId: job.jobId, waitSec: -5 })).state, "running");
    const warnings = [];
    const onWarning = (w) => warnings.push(w.name);
    process.on("warning", onWarning);
    try {
      const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 1e10 }));
      assert.equal(st.state, "succeeded", st.error);
    } finally {
      process.off("warning", onWarning);
    }
    assert.ok(!warnings.includes("TimeoutOverflowWarning"));
  });

  it("operator pythonPath is the default interpreter unless media.interpreters names one", async () => {
    const missing = join(tmp, "no-such-python");
    const a = await make({ pythonPath: missing });
    const jobA = ok(await a.call("media_job_start", { skill: SKILL, kind: "hand-off", input: {} }));
    const stA = ok(await a.call("media_job_status", { jobId: jobA.jobId, waitSec: 30 }));
    assert.equal(stA.state, "failed");
    assert.match(stA.error, /spawn_failed/);
    assert.ok(!stA.error.includes(missing), `no absolute path in what the model sees: ${stA.error}`);

    const b = await make({ pythonPath: missing, config: { interpreters: { default: ["python3"] } } });
    const jobB = ok(await b.call("media_job_start", { skill: SKILL, kind: "hand-off", input: {} }));
    assert.equal(ok(await b.call("media_job_status", { jobId: jobB.jobId, waitSec: 30 })).state, "succeeded");
  });

  it("media_source_open refuses a path outside the workspace, also through a symlink, and lists shared artifacts", async () => {
    const { call, workspaceDir } = await make();
    writeFileSync(join(tmp, "outside.mp4"), "outside");
    refused(await call("media_source_open", { path: join(tmp, "outside.mp4") }), "source_outside");
    refused(await call("media_source_open", { path: "../outside.mp4" }), "source_outside");
    symlinkSync(join(tmp, "outside.mp4"), join(workspaceDir, "media", "link.mp4"));
    refused(await call("media_source_open", { path: "media/link.mp4" }), "source_outside");

    const { src, indexId } = await openAndIndex(call);
    assert.deepEqual(src.shared, []);
    const later = await make({ workspaceDir });
    const again = ok(await later.call("media_source_open", { path: "media/game.mp4" }));
    assert.equal(again.sha256, src.sha256);
    assert.deepEqual(again.shared.map((a) => [a.artifactId, a.kind]), [[indexId, "event-index"]]);
    // The shared index is usable from the later run, for this source.
    ok(await later.call("media_find_events", { indexArtifactId: indexId }));
  });
});

describe("media story tools: role proxy", () => {
  it("a job gets a loopback role proxy when inference is configured; dispose closes it", async () => {
    const { call, media } = await make();
    const job = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: {} }));
    const st = ok(await call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
    assert.match(st.facts.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    await media.dispose();
    await assert.rejects(fetch(`${st.facts.proxyUrl}/role/writer`, { method: "POST" }));

    const none = await make({ inference: undefined });
    const job2 = ok(await none.call("media_job_start", { skill: SKILL, kind: "hand-off", input: {} }));
    assert.equal(ok(await none.call("media_job_status", { jobId: job2.jobId, waitSec: 30 })).facts.proxyUrl, null);
  });
});

describe("media story tools: prep jobs outlive the run", () => {
  const PREP_KINDS = [...APPROVED, "prep-index"];
  function newPrep(workspaceDir) {
    const prep = new MediaPrep({ config: { workspaceDir }, inference: INFERENCE, env: process.env });
    disposers.push(() => prep.close());
    return prep;
  }
  const prepIndex = (call, sourceArtifactId, input = {}) =>
    call("media_job_start", { skill: SKILL, kind: "prep-index", input: { events: EVENTS, ...input }, sourceArtifactId });

  it("a prep job keeps running after its run ends, succeeds, is shared, and a later run reads its status; non-prep jobs are cancelled", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const run1 = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const src = ok(await run1.call("media_source_open", { path: "media/game.mp4" }));
    const p = ok(await prepIndex(run1.call, src.sourceArtifactId, { sleep: 1, mode: "unshared" }));
    const h = ok(await run1.call("media_job_start", { skill: SKILL, kind: "hand-off", input: { sleep: 30 } }));
    await run1.media.dispose();
    assert.equal(ok(await run1.call("media_job_status", { jobId: h.jobId })).state, "canceled");

    const run2 = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const st = ok(await run2.call("media_job_status", { jobId: p.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    const indexId = st.artifacts[0].artifactId;
    // The job did not mark it shared; a prep job's artifacts are shared on success.
    const again = ok(await run2.call("media_source_open", { path: "media/game.mp4" }));
    assert.deepEqual(again.shared.map((a) => [a.artifactId, a.kind]), [[indexId, "event-index"]]);
    ok(await run2.call("media_find_events", { indexArtifactId: indexId }));
    // A job of another run that is not a prep job stays unknown.
    refused(await run2.call("media_job_status", { jobId: h.jobId }), "unknown_job");
  });

  it("a prep job's metadata is shared beside its index, and a later run hands it to a job that names it", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const run1 = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const src = ok(await run1.call("media_source_open", { path: "media/game.mp4" }));
    const p = ok(await prepIndex(run1.call, src.sourceArtifactId, { mode: "metadata" }));
    assert.equal(ok(await run1.call("media_job_status", { jobId: p.jobId, waitSec: 30 })).state, "succeeded");

    const run2 = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const again = ok(await run2.call("media_source_open", { path: "media/game.mp4" }));
    assert.deepEqual(again.shared.map((a) => a.kind).sort(), ["event-index", "metadata"]);
    const meta = again.shared.find((a) => a.kind === "metadata").artifactId;
    const job = ok(await run2.call("media_job_start", { skill: SKILL, kind: "hand-off", input: { meta } }));
    const st = ok(await run2.call("media_job_status", { jobId: job.jobId, waitSec: 30 }));
    assert.equal(st.facts.artifacts[meta].kind, "metadata");
    assert.deepEqual(JSON.parse(readFileSync(st.facts.artifacts[meta].path, "utf8")), { board: ["ARMY", "USAF"] });
    // An index id is not a metadata id.
    const index = again.shared.find((a) => a.kind === "event-index").artifactId;
    refused(await run2.call("media_job_start", { skill: SKILL, kind: "hand-off", input: { meta: index } }), "artifact_wrong_kind");
  });

  it("closing the prep jobs cancels a running one", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const { call } = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const p = ok(await prepIndex(call, src.sourceArtifactId, { sleep: 30 }));
    assert.equal(ok(await call("media_job_status", { jobId: p.jobId })).state, "running");
    await prep.close();
    assert.equal(ok(await call("media_job_status", { jobId: p.jobId })).state, "canceled");
  });

  it("a prep job's role-proxy token is refused once the job has ended", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const { call } = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const p = ok(await prepIndex(call, src.sourceArtifactId, { mode: "leak-token" }));
    const st = ok(await call("media_job_status", { jobId: p.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    const { url, token } = st.facts;
    assert.match(token, /^[0-9a-f]{64}$/);
    const post = (bearer) => new Promise((resolve, reject) => {
      const req = http.request(`${url}/role/eyes`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` } },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.end(JSON.stringify({ input: "x" }));
    });
    // Revocation is chained on the job's end; give that microtask-scale step a moment.
    for (let i = 0; i < 50 && (await post(token)) !== 401; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await post(token), 401);
    // A job started after it still gets a working token.
    const p2 = ok(await prepIndex(call, src.sourceArtifactId, { mode: "leak-token", sleep: 1 }));
    const st2 = ok(await call("media_job_status", { jobId: p2.jobId, waitSec: 30 }));
    assert.notEqual(st2.facts.token, token);
  });

  it("a host that ran a prep job exits by itself, without closeMedia()", async () => {
    const workspaceDir = newWorkspace();
    const decl = { skill: SKILL, ...JSON.parse(readFileSync(join(pack, "jobs.json"), "utf8")).jobs.find((j) => j.kind === "prep-index") };
    const script = join(tmp, `host-${n++}.mjs`);
    writeFileSync(script, `
import { MediaPrep } from ${JSON.stringify(join(repoRoot, "dist/media/prep.js"))};
const o = JSON.parse(process.argv[2]);
const prep = new MediaPrep({ config: { workspaceDir: o.workspaceDir }, inference: o.inference, env: process.env });
const rec = await prep.start({ skillDir: o.skillDir, bundleSha256: o.sha, decl: o.decl, input: { events: o.events },
  source: { path: o.workspaceDir + "/media/game.mp4", sha256: o.sourceSha, rights: o.rights } }, { ended: false });
const st = await prep.status(rec.jobId, { waitSec: 30 });
console.log("state:" + st.state);
`);
    const arg = JSON.stringify({ workspaceDir, inference: INFERENCE, skillDir: pack, sha: SHA, decl, events: EVENTS, sourceSha: SOURCE_SHA, rights: RIGHTS });
    // Async spawn: this process also serves the mock model the job calls.
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script, arg], { env: { ...process.env, ...allow(PREP_KINDS) } });
      let stdout = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stdout += c));
      const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
      child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout }); });
    });
    assert.deepEqual([out.code, out.signal], [0, null], `host did not exit by itself: ${out.stdout}`);
    assert.match(out.stdout, /state:succeeded/);
  });

  it("at most 4 prep jobs run at once (prep_busy)", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const { call } = await make({ workspaceDir, prep, kinds: PREP_KINDS });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    for (let i = 0; i < 4; i++) ok(await prepIndex(call, src.sourceArtifactId, { sleep: 30 }));
    refused(await prepIndex(call, src.sourceArtifactId, { sleep: 30 }), "prep_busy");
    await prep.close();
  });

  it("without an engine's prep jobs the tools keep their own, closed with the tools", async () => {
    const { call, media } = await make({ kinds: PREP_KINDS });
    const src = ok(await call("media_source_open", { path: "media/game.mp4" }));
    const p = ok(await prepIndex(call, src.sourceArtifactId, { sleep: 30 }));
    await media.dispose();
    assert.equal(ok(await call("media_job_status", { jobId: p.jobId })).state, "canceled");
  });

  it("a prep declaration whose produces is not all per-game kinds (video) is dropped", async () => {
    const { media, call } = await make({ kinds: [...PREP_KINDS, "prep-video"] });
    refused(await call("media_job_start", { skill: SKILL, kind: "prep-video", input: {} }), "unknown_kind");
    assert.ok(!JSON.stringify(Object.values(media.tools).map((t) => t.description)).includes("prep-video"));
  });
});

// ---------------------------------------------------------------------------
// Engine wiring
// ---------------------------------------------------------------------------

const USAGE = { inputTokens: { total: 4, noCache: 4 }, outputTokens: { total: 2, text: 2 } };
const generated = (content) => ({
  content,
  finishReason: { unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
  usage: USAGE,
  warnings: [],
});
const systemText = (call) => call.prompt.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
const isVerdictCall = (call) => /JSON verdict|fact-checker/.test(systemText(call));

function storyEngine(config) {
  const model = new MockLanguageModelV3({
    doGenerate: async (call) => {
      if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
      const toolMsgs = call.prompt.filter((m) => m.role === "tool").length;
      if (toolMsgs === 0) return generated([{ type: "tool-call", toolCallId: "t1", toolName: "host_scores", input: "{}" }]);
      if (toolMsgs === 1) return generated([{ type: "tool-call", toolCallId: "t2", toolName: "story_facts_collect", input: "{}" }]);
      return generated([{ type: "text", text: "Done." }]);
    },
  });
  const engine = new sportsclawEngine({
    thinkingBudget: 0,
    hostTools: { host_scores: { description: "scores", inputSchema: { type: "object", properties: {} }, execute: () => "Final 101-99" } },
    ...config,
  });
  engine.mainModel = model;
  engine.registry = { getInstalledSkills: () => [], getAllToolSpecs: () => [], getSkillName: () => undefined };
  engine.setToolAllowlist(["host_scores", "story_facts_collect"]);
  return { engine, model };
}

describe("engine wiring", () => {
  it("with config.media unset the engine offers none of the media tools", () => {
    const engine = new sportsclawEngine({ thinkingBudget: 0 });
    const names = engine.listToolNames();
    for (const name of MEDIA_TOOL_NAMES) assert.ok(!names.includes(name), name);
  });

  it("with config.media set the names are listed, and a host tool may not reuse one", () => {
    const workspaceDir = newWorkspace();
    const names = new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir } }).listToolNames();
    for (const name of MEDIA_TOOL_NAMES) assert.ok(names.includes(name), name);
    const clash = new sportsclawEngine({
      thinkingBudget: 0, media: { workspaceDir },
      hostTools: { story_render: { description: "x", inputSchema: { type: "object" }, execute: () => "x" } },
    });
    assert.throws(() => clash.listToolNames(), /collides with an engine tool/);
  });

  it("a run records mediaSteps on its trace, facts leave out host tools unless listed, and the prompt names the tools", async () => {
    const workspaceDir = newWorkspace();
    const { engine, model } = storyEngine({ media: { workspaceDir } });
    const result = await engine.runDetailed("Make the story.", { historyMode: "caller" });
    const factsOut = JSON.parse(result.toolResults.find((r) => r.toolName === "story_facts_collect").output);
    assert.deepEqual(factsOut.facts, []);
    assert.deepEqual(result.trace.mediaSteps, [{ tool: "story_facts_collect", artifactIds: [factsOut.factsArtifactId], input: {} }]);
    assert.deepEqual(result.trace.mediaReceipts, []);
    const prompt = systemText(model.doGenerateCalls[0]);
    assert.match(prompt, /story_facts_collect/);
    assert.match(prompt, /SKILL\.md/);

    const listed = storyEngine({ media: { workspaceDir, factTools: ["host_scores"] } });
    const r2 = await listed.engine.runDetailed("Make the story.", { historyMode: "caller" });
    const f2 = JSON.parse(r2.toolResults.find((r) => r.toolName === "story_facts_collect").output);
    assert.deepEqual(f2.facts, [{ factId: "fact_1", toolName: "host_scores" }]);
  });

  it("without config.media the prompt has no media section and the trace no media fields", async () => {
    const { model, engine } = storyEngine({});
    const result = await engine.runDetailed("Make the story.", { historyMode: "caller" });
    assert.doesNotMatch(systemText(model.doGenerateCalls[0]), /media_source_open|## Media stories/);
    assert.equal(result.trace.mediaSteps, undefined);
    assert.equal(result.trace.mediaReceipts, undefined);
  });

  it("a clearance passed in run options clears that run only", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async (call) => {
        if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
        const tools = call.prompt.filter((m) => m.role === "tool");
        const text = JSON.stringify(tools.slice(-1));
        const source = /art_[0-9a-f]{16}/.exec(JSON.stringify(tools))?.[0];
        if (tools.length === 0) return generated([{ type: "tool-call", toolCallId: "o1", toolName: "media_source_open", input: JSON.stringify({ path: "media/game.mp4" }) }]);
        if (/job_[0-9a-f]{16}|error_code/.test(text)) return generated([{ type: "text", text: "Done." }]);
        return generated([{ type: "tool-call", toolCallId: "s1", toolName: "media_job_start", input: JSON.stringify({ skill: SKILL, kind: "make-index", input: { events: EVENTS }, sourceArtifactId: source }) }]);
      },
    });
    const engine = new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir: newWorkspace() } });
    engine.mainModel = model;
    engine.registry = { getInstalledSkills: () => [], getAllToolSpecs: () => [], getSkillName: () => undefined };
    engine.skillGuides = GUIDES;
    engine.setToolAllowlist(["media_source_open", "media_job_start"]);
    process.env[JOB_ALLOWLIST_ENV] = allow(APPROVED)[JOB_ALLOWLIST_ENV];
    const started = (result) => JSON.parse(result.toolResults.find((r) => r.toolName === "media_job_start").output);
    try {
      const first = await engine.runDetailed("Index the game.", { historyMode: "caller", mediaClearances: CLEARED });
      assert.match(started(first).jobId ?? "", /^job_/, JSON.stringify(started(first)));
      const second = await engine.runDetailed("Index the game.", { historyMode: "caller" });
      assert.equal(started(second).error_code, "rights_required");
    } finally {
      delete process.env[JOB_ALLOWLIST_ENV];
    }
  });

  it("a job's role-proxy call leaves its receipt on the run trace", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async (call) => {
        if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
        const toolText = JSON.stringify(call.prompt.filter((m) => m.role === "tool"));
        const jobId = /job_[0-9a-f]{16}/.exec(toolText)?.[0];
        if (!jobId) {
          return generated([{ type: "tool-call", toolCallId: "t1", toolName: "media_job_start", input: JSON.stringify({ skill: SKILL, kind: "hand-off", input: { callProxy: true } }) }]);
        }
        if (!toolText.includes("succeeded")) {
          return generated([{ type: "tool-call", toolCallId: "t2", toolName: "media_job_status", input: JSON.stringify({ jobId, waitSec: 30 }) }]);
        }
        return generated([{ type: "text", text: "Done." }]);
      },
    });
    const engine = new sportsclawEngine({ thinkingBudget: 0, media: { workspaceDir: newWorkspace() }, inference: { roles: { eyes: INFERENCE.roles.eyes } } });
    engine.mainModel = model;
    engine.registry = { getInstalledSkills: () => [], getAllToolSpecs: () => [], getSkillName: () => undefined };
    engine.skillGuides = GUIDES;
    engine.setToolAllowlist(["media_job_start", "media_job_status"]);
    process.env[JOB_ALLOWLIST_ENV] = allow(APPROVED)[JOB_ALLOWLIST_ENV];
    try {
      const result = await engine.runDetailed("Run the job.", { historyMode: "caller" });
      assert.deepEqual(result.trace.mediaSteps.map((s) => s.tool), ["media_job_start", "media_job_status"]);
      const status = JSON.parse(result.toolResults.find((r) => r.toolName === "media_job_status").output);
      assert.equal(status.facts.proxyStatus, 200);
      assert.deepEqual(result.trace.mediaReceipts.map((r) => [r.kind, r.modelId, r.status]), [["generate", "eyes-model", "completed"]]);
    } finally {
      delete process.env[JOB_ALLOWLIST_ENV];
    }
  });

  /** An engine whose model makes the tool calls in `steps` (one per turn), then answers "Done.". */
  function scriptedEngine(config) {
    let steps = [];
    const model = new MockLanguageModelV3({
      doGenerate: async (call) => {
        if (isVerdictCall(call)) return generated([{ type: "text", text: JSON.stringify({ isValid: true, discrepancies: [] }) }]);
        const tools = call.prompt.filter((m) => m.role === "tool");
        const next = steps[tools.length];
        if (!next) return generated([{ type: "text", text: "Done." }]);
        const input = typeof next[1] === "function" ? next[1](JSON.stringify(tools)) : next[1];
        return generated([{ type: "tool-call", toolCallId: `c${tools.length}`, toolName: next[0], input: JSON.stringify(input) }]);
      },
    });
    const engine = new sportsclawEngine({ thinkingBudget: 0, ...config });
    engine.mainModel = model;
    engine.registry = { getInstalledSkills: () => [], getAllToolSpecs: () => [], getSkillName: () => undefined };
    engine.skillGuides = GUIDES;
    engine.setToolAllowlist([...MEDIA_TOOL_NAMES]);
    const run = async (s) => {
      steps = s;
      return engine.runDetailed("Go.", { historyMode: "caller" });
    };
    const out = (result, tool) => JSON.parse(result.toolResults.filter((r) => r.toolName === tool).at(-1).output);
    return { engine, run, out };
  }

  it("a prep job outlives its run: a later run reads it and sees its artifact shared; its late receipt goes to mediaPrepReceipts; closeMedia cancels", async () => {
    const workspaceDir = newWorkspace();
    const { engine, run, out } = scriptedEngine({
      media: { workspaceDir, clearances: CLEARED }, inference: { roles: { eyes: INFERENCE.roles.eyes } },
    });
    process.env[JOB_ALLOWLIST_ENV] = allow([...APPROVED, "prep-index"])[JOB_ALLOWLIST_ENV];
    const startPrep = (sleep) => (tools) => ({
      skill: SKILL, kind: "prep-index", input: { events: EVENTS, sleep }, sourceArtifactId: /art_[0-9a-f]{16}/.exec(tools)[0],
    });
    try {
      const first = await run([["media_source_open", { path: "media/game.mp4" }], ["media_job_start", startPrep(2)]]);
      const { jobId } = out(first, "media_job_start");
      assert.match(jobId ?? "", /^job_/, JSON.stringify(out(first, "media_job_start")));
      assert.deepEqual(first.trace.mediaReceipts, [], "the job's model call comes after its run ended");

      const second = await run([["media_job_status", { jobId, waitSec: 30 }], ["media_source_open", { path: "media/game.mp4" }]]);
      const st = out(second, "media_job_status");
      assert.equal(st.state, "succeeded", st.error);
      assert.deepEqual(out(second, "media_source_open").shared.map((a) => a.artifactId), [st.artifacts[0].artifactId]);
      assert.deepEqual(second.trace.mediaReceipts, []);
      assert.deepEqual(engine.mediaPrepReceipts().map((r) => [r.kind, r.modelId, r.status]), [["generate", "eyes-model", "completed"]]);
      assert.deepEqual(engine.mediaPrepReceipts(), [], "drained");

      const third = await run([["media_source_open", { path: "media/game.mp4" }], ["media_job_start", startPrep(30)]]);
      const slow = out(third, "media_job_start").jobId;
      await engine.closeMedia();
      const fourth = await run([["media_job_status", { jobId: slow }]]);
      assert.equal(out(fourth, "media_job_status").state, "canceled");
    } finally {
      delete process.env[JOB_ALLOWLIST_ENV];
      await engine.closeMedia();
    }
  });

  it("a run that fails before its turn leaves no trace, not the last run's trace with its steps", async () => {
    const { engine, run } = scriptedEngine({ media: { workspaceDir: newWorkspace() } });
    const first = await run([["story_facts_collect", {}]]);
    assert.equal(first.trace.mediaSteps.length, 1);
    await assert.rejects(engine.runDetailed("Go.", { historyMode: "caller", media: [{ kind: "nope" }] }));
    assert.equal(engine.lastRunTrace, null);
  });

  it("tool results are kept for story_facts_collect only when the run has media tools", async () => {
    const { engine } = storyEngine({});
    await engine.runDetailed("Make the story.", { historyMode: "caller" });
    assert.deepEqual(engine._runToolResults, []);
  });
});

describe("media story tools: a job runs after other jobs (after, fromJob)", () => {
  const KINDS = [...APPROVED, "prep-index", "prep-track"];
  function newPrep(workspaceDir) {
    const prep = new MediaPrep({ config: { workspaceDir }, inference: INFERENCE, env: process.env });
    disposers.push(() => prep.close());
    return prep;
  }
  async function opened(over = {}) {
    const workspaceDir = over.workspaceDir ?? newWorkspace();
    const prep = over.prep ?? newPrep(workspaceDir);
    const run = await make({ workspaceDir, prep, kinds: KINDS, ...over });
    const src = ok(await run.call("media_source_open", { path: "media/game.mp4" }));
    return { ...run, prep, src };
  }
  const index = (call, src, input = {}) =>
    call("media_job_start", { skill: SKILL, kind: "prep-index", input: { events: EVENTS, ...input }, sourceArtifactId: src.sourceArtifactId });
  const track = (call, src, input) => call("media_job_start", { skill: SKILL, kind: "prep-track", input, sourceArtifactId: src.sourceArtifactId });
  const statusFile = (workspaceDir, jobId) => JSON.parse(readFileSync(join(workspaceDir, "jobs", jobId, "status.json"), "utf8"));

  it("index -> track -> hand-off started in one go: each waits queued, then runs on its parent's artifact; steps and manifest record after", async () => {
    const { call, media, src } = await opened();
    const p1 = ok(await index(call, src, { sleep: 1 }));
    const p2 = ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    assert.deepEqual([p2.state, p2.prep, p2.after, p2.waitingFor], ["queued", true, [p1.jobId], [p1.jobId]]);
    const h = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p2.jobId } } }));
    assert.equal(h.state, "queued");
    const q = ok(await call("media_job_status", { jobId: h.jobId }));
    assert.deepEqual([q.state, q.after, q.waitingFor], ["queued", [p2.jobId], [p2.jobId]]);

    const done = ok(await call("media_job_status", { jobId: h.jobId, waitSec: 30 }));
    assert.equal(done.state, "succeeded", done.error);
    const s1 = ok(await call("media_job_status", { jobId: p1.jobId }));
    const s2 = ok(await call("media_job_status", { jobId: p2.jobId }));
    const indexId = s1.artifacts.find((a) => a.kind === "event-index").artifactId;
    const tracksId = s2.artifacts[0].artifactId;
    assert.deepEqual(Object.keys(s2.facts.artifacts), [indexId], "track got the index its parent made");
    assert.equal(s2.facts.artifacts[indexId].kind, "event-index");
    assert.deepEqual(Object.keys(done.facts.artifacts), [tracksId], "hand-off got the tracks its parent made");
    assert.deepEqual(s2.after, [p1.jobId]);
    assert.equal("waitingFor" in s2, false);

    const starts = media.steps.filter((s) => s.tool === "media_job_start");
    assert.deepEqual(starts.map((s) => s.after), [undefined, [p1.jobId], [p2.jobId]]);
    assert.deepEqual(starts[1].input.input, { index: { fromJob: p1.jobId } });
    const recorded = buildRunManifest({
      sportsclawVersion: "test", provider: "openai", model: "m", sampling: {}, maxOutputTokens: 1, maxTurns: 1, thinkingBudget: 0, env: {},
      trace: { offeredTools: [], toolSurfaceSha256: "x", providerWarnings: [], parallelAgents: false, mediaSteps: media.steps },
    }).run.media_steps.filter((s) => s.tool === "media_job_start");
    assert.deepEqual(recorded.map((s) => s.after), [undefined, [p1.jobId], [p2.jobId]]);
  });

  it("a parent that fails fails its dependents with dependency_failed naming it, down the chain, with status.json", async () => {
    const { call, src, workspaceDir } = await opened();
    const p1 = ok(await index(call, src));
    const p2 = ok(await track(call, src, { index: { fromJob: p1.jobId }, fail: 1 }));
    const h = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p2.jobId } } }));
    const st = ok(await call("media_job_status", { jobId: h.jobId, waitSec: 30 }));
    assert.equal(st.state, "failed");
    assert.match(st.error, new RegExp(`^dependency_failed: job ${p2.jobId} failed \\(exit_code\\)`));
    const file = statusFile(workspaceDir, h.jobId);
    assert.deepEqual([file.state, file.errorCode], ["failed", "dependency_failed"]);
    assert.match(file.error, new RegExp(p2.jobId));
    // Once the parent has failed, a new dependent is refused at start.
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p2.jobId } } }), "dependency_failed");
  });

  it("a cancelled parent fails its dependent; a cancelled queued job ends canceled and never starts", async () => {
    const { call, src, workspaceDir } = await opened();
    const p1 = ok(await index(call, src, { sleep: 30 }));
    const p2 = ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    const p3 = ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    const c3 = ok(await call("media_job_cancel", { jobId: p3.jobId }));
    assert.equal(c3.state, "canceled");
    assert.deepEqual([statusFile(workspaceDir, p3.jobId).state, statusFile(workspaceDir, p3.jobId).errorCode], ["canceled", "canceled"]);
    ok(await call("media_job_cancel", { jobId: p1.jobId }));
    const st = ok(await call("media_job_status", { jobId: p2.jobId, waitSec: 30 }));
    assert.equal(st.state, "failed");
    assert.match(st.error, new RegExp(`^dependency_failed: job ${p1.jobId} canceled`));
    assert.equal(existsSync(join(workspaceDir, "jobs", p3.jobId, "out")), false, "the cancelled job never ran");
  });

  it("refused at start: unknown parent, a kind the parent does not make, another source, another workspace, bad input", async () => {
    const { call, src, workspaceDir } = await opened();
    const p1 = ok(await index(call, src, { sleep: 5 }));
    // A job can only name jobs already started, so no chain can loop back on itself.
    refused(await track(call, src, { index: { fromJob: "job_0000000000000000" } }), "dependency_unknown");
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: {}, after: ["job_1234567890abcdef"] }), "dependency_unknown");
    // hand-off's "tracks" takes subject-tracks; prep-index makes event-index and metadata.
    const kind = await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p1.jobId } } });
    refused(kind, "dependency_kind");
    assert.match(kind.message, /subject-tracks/);
    // A second video in the workspace is another source.
    writeFileSync(join(workspaceDir, "media", "other.mp4"), "other bytes");
    const other = ok(await call("media_source_open", { path: "media/other.mp4" }));
    refused(await track(call, other, { index: { fromJob: p1.jobId } }), "dependency_source");
    // Input checks run now, with the placeholder standing in for an id.
    refused(await track(call, src, { index: { fromJob: p1.jobId }, sleep: "long" }), "invalid_input");
    refused(await track(call, src, { index: { fromJob: 7 } }), "invalid_input");
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: {}, after: "job_x" }), "invalid_input");
    // A prep job of an engine whose workspace is another one.
    const elsewhere = newWorkspace();
    const prep2 = newPrep(elsewhere);
    const run2 = await make({ workspaceDir: elsewhere, prep: prep2, kinds: KINDS });
    const src2 = ok(await run2.call("media_source_open", { path: "media/game.mp4" }));
    const far = ok(await index(run2.call, src2, { sleep: 5 }));
    const mixed = await make({ workspaceDir, prep: prep2, kinds: KINDS });
    const src3 = ok(await mixed.call("media_source_open", { path: "media/game.mp4" }));
    refused(await track(mixed.call, src3, { index: { fromJob: far.jobId } }), "dependency_workspace");
  });

  it("parents already done: the job starts at once with their artifacts; one with no artifact of the kind -> dependency_output", async () => {
    const { call, src } = await opened();
    const p1 = ok(await index(call, src));
    assert.equal(ok(await call("media_job_status", { jobId: p1.jobId, waitSec: 30 })).state, "succeeded");
    const p2 = ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    assert.equal(p2.state, "running");
    assert.deepEqual(p2.after, [p1.jobId]);
    assert.equal(ok(await call("media_job_status", { jobId: p2.jobId, waitSec: 30 })).state, "succeeded");
    // prep-index without mode "metadata" makes no metadata.
    refused(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { meta: { fromJob: p1.jobId } } }), "dependency_output");
    // Queued, the same mistake fails the job when its parent is done; two tracks are as bad as none.
    const p3 = ok(await track(call, src, { index: { fromJob: p1.jobId }, mode: "twice", sleep: 1 }));
    const h = ok(await call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p3.jobId } } }));
    const st = ok(await call("media_job_status", { jobId: h.jobId, waitSec: 30 }));
    assert.equal(st.state, "failed");
    assert.match(st.error, /^dependency_output: Job job_[0-9a-f]+ made 2 subject-tracks artifacts/);
  });

  it("approval is checked when a queued job starts: a bundle changed meanwhile -> bundle_changed, nothing runs", async () => {
    const copy = join(tmp, `packs-${n++}`, SKILL);
    cpSync(pack, copy, { recursive: true });
    const { call, src } = await opened({ guides: [{ id: SKILL, name: SKILL, description: "", body: "", dir: copy }] });
    const p1 = ok(await index(call, src, { sleep: 1 }));
    const p2 = ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    appendFileSync(join(copy, "scripts", "track.py"), "\n# changed\n");
    const st = ok(await call("media_job_status", { jobId: p2.jobId, waitSec: 30 }));
    assert.equal(st.state, "failed");
    assert.match(st.error, /^bundle_changed: /);
  });

  it("queued prep jobs outlive their run; a queued non-prep job is cancelled with it; closing the prep jobs cancels a queued one", async () => {
    const workspaceDir = newWorkspace();
    const prep = newPrep(workspaceDir);
    const run1 = await opened({ workspaceDir, prep });
    const p1 = ok(await index(run1.call, run1.src, { sleep: 1 }));
    const p2 = ok(await track(run1.call, run1.src, { index: { fromJob: p1.jobId } }));
    const h = ok(await run1.call("media_job_start", { skill: SKILL, kind: "hand-off", input: { tracks: { fromJob: p2.jobId } } }));
    await run1.media.dispose();
    assert.equal(ok(await run1.call("media_job_status", { jobId: h.jobId })).state, "canceled");
    const run2 = await make({ workspaceDir, prep, kinds: KINDS });
    const st = ok(await run2.call("media_job_status", { jobId: p2.jobId, waitSec: 30 }));
    assert.equal(st.state, "succeeded", st.error);
    const again = ok(await run2.call("media_source_open", { path: "media/game.mp4" }));
    assert.ok(again.shared.some((a) => a.artifactId === st.artifacts[0].artifactId), "the tracks are shared for the source");

    const slow = ok(await index(run2.call, again, { sleep: 30 }));
    const waiting = ok(await track(run2.call, again, { index: { fromJob: slow.jobId } }));
    await prep.close();
    assert.equal(ok(await run2.call("media_job_status", { jobId: waiting.jobId })).state, "canceled");
    assert.equal(statusFile(workspaceDir, waiting.jobId).state, "canceled");
  });

  it("a queued prep job holds one of the 4 prep places (prep_busy)", async () => {
    const { call, src, prep } = await opened();
    const p1 = ok(await index(call, src, { sleep: 30 }));
    for (let i = 0; i < 3; i++) ok(await track(call, src, { index: { fromJob: p1.jobId } }));
    refused(await track(call, src, { index: { fromJob: p1.jobId } }), "prep_busy");
    await prep.close();
  });
});
