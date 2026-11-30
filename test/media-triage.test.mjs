/**
 * Media triage (src/media-triage.ts): shadow image triage and the highlight
 * clip check, both on Gemini Decisions. Every call goes through an injected
 * transport; the image and video bytes are tiny placeholders.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { GEMINI_DECISIONS_ENDPOINT } from "../dist/gemini-decision-client.js";
import { checkHighlightClip, createImageTriage, IMAGE_KINDS, IMAGE_SPORTS } from "../dist/media-triage.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const ENV = { SPORTSCLAW_MEDIA_TRIAGE: "shadow", SPORTSCLAW_MEDIA_TRIAGE_DATA_POLICY: "cloud_allowed", GEMINI_API_KEY: "synthetic-gemini-test-key" };

function choice(question, chosen) {
  const labels = Object.keys(question.criteria);
  return { type: "choice", choice: chosen, confidence: 0.9,
    probabilities: Object.fromEntries(labels.map((l) => [l, l === chosen ? 0.9 : 0.1 / (labels.length - 1)])) };
}

function recorder(answer) {
  const calls = [];
  const transport = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [id, answer(id, q)]));
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 300, total_output_tokens: 0 } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  return { calls, transport };
}

describe("image triage", () => {
  it("is off unless shadow mode and cloud consent are both set", () => {
    assert.equal(createImageTriage({}), undefined);
    assert.equal(createImageTriage({ ...ENV, SPORTSCLAW_MEDIA_TRIAGE_DATA_POLICY: "local_only" }), undefined);
  });

  it("sends the image to Gemini Decisions with the kind and sport questions", async () => {
    const { calls, transport } = recorder((id, q) => choice(q, id === "kind" ? "bet_slip" : "soccer"));
    const triage = await createImageTriage(ENV, { transport })({ data: PNG, mimeType: "image/png" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, GEMINI_DECISIONS_ENDPOINT);
    assert.deepEqual(Object.keys(calls[0].body.questions.kind.criteria), Object.keys(IMAGE_KINDS));
    assert.deepEqual(Object.keys(calls[0].body.questions.sport.criteria), Object.keys(IMAGE_SPORTS));
    assert.equal(calls[0].body.input[1].type, "image");
    assert.equal(triage.kind, "bet_slip");
    assert.equal(triage.sport, "soccer");
  });

  it("skips an unsupported image type and a failed provider without throwing", async () => {
    const run = createImageTriage(ENV, { transport: async () => new Response("{}", { status: 500 }) });
    assert.equal(await run({ data: PNG, mimeType: "image/gif" }), undefined);
    assert.equal(await run({ data: PNG, mimeType: "image/png" }), undefined);
  });
});

describe("highlight clip check", () => {
  it("needs consent and a supported video type", async () => {
    const transport = async () => assert.fail("no request may be sent");
    assert.equal(await checkHighlightClip({ data: "AAAA", mimeType: "video/mp4", play: "goal" }, { GEMINI_API_KEY: "k" }, { transport }), undefined);
    assert.equal(await checkHighlightClip({ data: "AAAA", mimeType: "video/avi", play: "goal" },
      { SPORTSCLAW_CLIP_CHECK_DATA_POLICY: "cloud_allowed", GEMINI_API_KEY: "k" }, { transport }), undefined);
  });

  it("asks whether the clip shows the labelled play, with the play as state", async () => {
    const { calls, transport } = recorder(() => ({ type: "noul", noul: 0.88, confidence: 0.88 }));
    const result = await checkHighlightClip({ data: "AAAA", mimeType: "video/mp4", play: "Kelce 12-yard touchdown catch" },
      { SPORTSCLAW_CLIP_CHECK_DATA_POLICY: "cloud_allowed", GEMINI_API_KEY: "k" }, { transport });
    assert.equal(result.shows, 0.88);
    assert.equal(calls[0].body.input[1].type, "video");
    assert.match(calls[0].body.input[0].text, /Kelce 12-yard touchdown catch/);
  });
});

describe("engine wiring", () => {
  it("starts image triage without awaiting it and logs no image data", () => {
    const source = readFileSync(new URL("../dist/engine.js", import.meta.url), "utf8");
    assert.match(source, /void this\.imageTriage\(img\)\.then/);
    assert.match(source, /image_triage \$\{JSON\.stringify\(\{ index, \.\.\.triage \}\)\}/);
  });
});
