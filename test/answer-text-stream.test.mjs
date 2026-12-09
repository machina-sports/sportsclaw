/**
 * Answer text streaming: streamWithText() (inference boundary) and the
 * text_delta coalescer. In-process LanguageModelV2 fakes, no network.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { tool, jsonSchema, stepCountIs, APICallError } from "ai";

import { streamWithText } from "../dist/inference/run.js";
import { createTextDeltaEmitter } from "../dist/text-delta-emitter.js";
import { buildOneShotRunOptions } from "../dist/index.js";

globalThis.AI_SDK_LOG_WARNINGS = false;

const USAGE = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };

function streamOf(parts) {
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
}

function textStep(chunks, finishReason = "stop") {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    ...chunks.map((delta) => ({ type: "text-delta", id: "t", delta })),
    { type: "text-end", id: "t" },
    { type: "finish", finishReason, usage: USAGE },
  ];
}

function fakeModel(steps) {
  let call = 0;
  return {
    specificationVersion: "v2",
    provider: "fake",
    modelId: "fake-stream",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("doGenerate must not be used");
    },
    async doStream() {
      const next = steps[call++];
      if (next instanceof Error) throw next;
      return { stream: streamOf(next) };
    },
  };
}

describe("streamWithText()", () => {
  it("passes answer text per step and resolves to generateText's fields", async () => {
    const model = fakeModel([
      [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "a" },
        { type: "text-delta", id: "a", delta: "Let me check." },
        { type: "text-end", id: "a" },
        { type: "reasoning-start", id: "r" },
        { type: "reasoning-delta", id: "r", delta: "SECRET THOUGHT" },
        { type: "reasoning-end", id: "r" },
        { type: "tool-call", toolCallId: "c1", toolName: "lookup", input: '{"q":"x"}' },
        { type: "finish", finishReason: "tool-calls", usage: USAGE },
      ],
      textStep(["Lakers ", "won ", "112-104."]),
    ]);
    const seen = [];
    const toolEvents = [];
    const result = await streamWithText(
      { purpose: "chat" },
      {
        model,
        prompt: "who won",
        stopWhen: stepCountIs(4),
        tools: {
          lookup: tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => "112-104" }),
        },
        experimental_onToolCallStart: ({ toolCall }) => toolEvents.push(`start:${toolCall.toolName}`),
        experimental_onToolCallFinish: ({ toolCall }) => toolEvents.push(`finish:${toolCall.toolName}`),
      },
      (step, delta) => seen.push([step, delta]),
    );
    assert.deepEqual(seen, [[0, "Let me check."], [1, "Lakers "], [1, "won "], [1, "112-104."]]);
    assert.equal(result.text, "Lakers won 112-104.");
    assert.equal(result.steps.length, 2);
    assert.ok(Array.isArray(result.response.messages));
    assert.equal(result.response.modelId, "fake-stream");
    assert.equal(result.totalUsage.totalTokens, 10);
    assert.equal(result.finishReason, "stop");
    assert.deepEqual(toolEvents, ["start:lookup", "finish:lookup"]);
  });

  it("throws the provider error itself so callers can read statusCode", async () => {
    const boom = new APICallError({
      message: "overloaded",
      url: "https://example.invalid",
      requestBodyValues: {},
      statusCode: 529,
      isRetryable: false,
    });
    const model = fakeModel([boom]);
    await assert.rejects(
      streamWithText({ purpose: "chat" }, { model, prompt: "x", maxRetries: 0 }, () => {}),
      (err) => err === boom || err?.lastError === boom || err?.statusCode === 529,
    );
  });

  it("throws on abort like generateText", async () => {
    const controller = new AbortController();
    const model = {
      specificationVersion: "v2",
      provider: "fake",
      modelId: "slow",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("unused");
      },
      async doStream({ abortSignal }) {
        return {
          stream: new ReadableStream({
            async pull(c) {
              c.enqueue({ type: "stream-start", warnings: [] });
              await sleep(20);
              if (abortSignal?.aborted) c.error(new DOMException("aborted", "AbortError"));
            },
          }),
        };
      },
    };
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(
      streamWithText({ purpose: "chat" }, { model, prompt: "x", abortSignal: controller.signal }, () => {}),
      (err) => err?.name === "AbortError" || controller.signal.aborted,
    );
  });

  it("a throwing observer never breaks the run", async () => {
    const model = fakeModel([textStep(["a", "b"])]);
    const result = await streamWithText({ purpose: "chat" }, { model, prompt: "x" }, () => {
      throw new Error("observer");
    });
    assert.equal(result.text, "ab");
  });
});

describe("createTextDeltaEmitter()", () => {
  it("coalesces chunks inside the interval and keeps step order", async () => {
    const events = [];
    const e = createTextDeltaEmitter((ev) => events.push(ev), 30);
    e.push(0, "Let ");
    e.push(0, "me");
    e.push(1, "The ");
    e.push(1, "Lakers");
    assert.deepEqual(events, [{ type: "text_delta", step: 0, delta: "Let me" }], "a new step flushes the old one first");
    await sleep(60);
    assert.deepEqual(events.at(-1), { type: "text_delta", step: 1, delta: "The Lakers" });
    e.push(1, " won");
    e.flush();
    assert.deepEqual(events.at(-1), { type: "text_delta", step: 1, delta: " won" });
    assert.equal(events.length, 3);
  });

  it("reset drops buffered text and tells consumers only after something was sent", async () => {
    const events = [];
    const e = createTextDeltaEmitter((ev) => events.push(ev), 30);
    e.reset();
    assert.deepEqual(events, [], "nothing sent yet, nothing to reset");
    e.push(0, "draft");
    e.flush();
    e.push(0, "unsent");
    e.reset();
    await sleep(50);
    assert.deepEqual(events, [
      { type: "text_delta", step: 0, delta: "draft" },
      { type: "text_reset" },
    ]);
  });

  it("an emitter that throws never breaks the caller", () => {
    const e = createTextDeltaEmitter(() => {
      throw new Error("down");
    }, 10);
    e.push(0, "x");
    e.flush();
    e.reset();
  });
});

describe("one-shot run options", () => {
  it("streamText is passed only with an onProgress callback", () => {
    const base = { agentIds: [], delegated: false };
    assert.equal(buildOneShotRunOptions({ ...base, streamText: true }).streamText, undefined);
    assert.equal(buildOneShotRunOptions({ ...base, streamText: true, onProgress: () => {} }).streamText, true);
    assert.equal(buildOneShotRunOptions({ ...base, onProgress: () => {} }).streamText, undefined);
  });
});
