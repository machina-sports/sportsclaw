/**
 * Provider `google` on Vertex AI (GOOGLE_AUTH_MODE=vertex).
 *
 * No network: global fetch is stubbed, and Application Default Credentials are
 * stubbed at google-auth-library's GoogleAuth.getClient, the call the Vertex
 * provider makes for its token. The end-to-end case proves the request goes to
 * Vertex with that bearer token and no API key.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { generateText } from "ai";
import { GoogleAuth } from "google-auth-library";

import {
  GOOGLE_VERTEX_DEFAULT_LOCATION,
  resolveGoogleVertexConfig,
  resolveModel,
} from "../dist/llm-providers.js";

const ENV_KEYS = [
  "GOOGLE_AUTH_MODE",
  "GOOGLE_VERTEX_PROJECT",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "SPORTSCLAW_LLM_GATEWAY",
  "SPORTSCLAW_GOOGLE_FALLBACK_MODELS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
const realGetClient = GoogleAuth.prototype.getClient;

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  globalThis.fetch = realFetch;
  GoogleAuth.prototype.getClient = realGetClient;
});

describe("resolveGoogleVertexConfig", () => {
  it("is off by default and in api_key mode", () => {
    assert.equal(resolveGoogleVertexConfig({}), undefined);
    assert.equal(resolveGoogleVertexConfig({ GOOGLE_AUTH_MODE: "api_key" }), undefined);
    assert.equal(resolveGoogleVertexConfig({ GOOGLE_AUTH_MODE: " " }), undefined);
  });

  it("reads project and defaults the location to global", () => {
    assert.equal(GOOGLE_VERTEX_DEFAULT_LOCATION, "global");
    assert.deepEqual(
      resolveGoogleVertexConfig({ GOOGLE_AUTH_MODE: "vertex", GOOGLE_VERTEX_PROJECT: " p1 " }),
      { project: "p1", location: "global" },
    );
    assert.deepEqual(
      resolveGoogleVertexConfig({
        GOOGLE_AUTH_MODE: "vertex",
        GOOGLE_VERTEX_PROJECT: "p1",
        GOOGLE_VERTEX_LOCATION: "europe-west4",
      }),
      { project: "p1", location: "europe-west4" },
    );
  });

  it("rejects an unknown auth mode instead of silently using a key", () => {
    assert.throws(
      () => resolveGoogleVertexConfig({ GOOGLE_AUTH_MODE: "Vertex" }),
      /GOOGLE_AUTH_MODE "Vertex" is invalid/,
    );
  });
});

describe("resolveModel(google) in vertex mode", () => {
  it("builds a Vertex model on the global endpoint", () => {
    process.env.GOOGLE_AUTH_MODE = "vertex";
    process.env.GOOGLE_VERTEX_PROJECT = "demo-project";
    delete process.env.GOOGLE_VERTEX_LOCATION;
    const model = resolveModel("google", "gemini-3.5-flash");
    assert.equal(model.provider, "google.vertex.chat");
    assert.equal(model.modelId, "gemini-3.5-flash");
  });

  it("fails clearly without a project", () => {
    process.env.GOOGLE_AUTH_MODE = "vertex";
    delete process.env.GOOGLE_VERTEX_PROJECT;
    assert.throws(() => resolveModel("google", "gemini-3.5-flash"), /needs GOOGLE_VERTEX_PROJECT/);
  });

  it("leaves api_key mode on the Gemini API", () => {
    delete process.env.GOOGLE_AUTH_MODE;
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key";
    assert.equal(resolveModel("google", "gemini-3.5-flash").provider, "google.generative-ai");
  });

  it("sends the request to Vertex with a bearer token from ADC and no API key", async () => {
    GoogleAuth.prototype.getClient = async function () {
      return { getAccessToken: async () => ({ token: "adc-token" }) };
    };
    process.env.GOOGLE_AUTH_MODE = "vertex";
    process.env.GOOGLE_VERTEX_PROJECT = "demo-project";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "must-not-be-sent";
    delete process.env.SPORTSCLAW_LLM_GATEWAY;
    delete process.env.SPORTSCLAW_GOOGLE_FALLBACK_MODELS;

    const calls = [];
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
      calls.push({ url, headers });
      if (new URL(url).host !== "aiplatform.googleapis.com") throw new Error(`unexpected request to ${url}`);
      return Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    };

    const { text } = await generateText({ model: resolveModel("google", "gemini-3.5-flash"), prompt: "ping" });
    assert.equal(text, "OK");

    const call = calls.find((c) => c.url.includes(":generateContent"));
    assert.ok(call, `no generateContent call in ${calls.map((c) => c.url).join(", ")}`);
    const url = new URL(call.url);
    assert.equal(url.host, "aiplatform.googleapis.com");
    assert.match(
      url.pathname,
      /\/projects\/demo-project\/locations\/global\/publishers\/google\/models\/gemini-3\.5-flash:generateContent$/,
    );
    assert.equal(url.searchParams.get("key"), null);
    assert.equal(call.headers.get("authorization"), "Bearer adc-token");
    assert.equal(call.headers.get("x-goog-api-key"), null);
  });

  it("gives Google auth the Vertex project so it never looks the project up", async () => {
    // Workload identity: without a project id, google-auth-library resolves one
    // through Cloud Resource Manager, which may be disabled in the pool project.
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    let seenProjectId;
    GoogleAuth.prototype.getClient = async function () {
      seenProjectId = await Promise.race([
        this.getProjectId(),
        new Promise((resolve) => setTimeout(() => resolve("<lookup did not finish>"), 2000)),
      ]).catch((err) => `<lookup failed: ${err.message}>`);
      return { getAccessToken: async () => ({ token: "adc-token" }) };
    };
    process.env.GOOGLE_AUTH_MODE = "vertex";
    process.env.GOOGLE_VERTEX_PROJECT = "demo-project";
    delete process.env.SPORTSCLAW_LLM_GATEWAY;
    delete process.env.SPORTSCLAW_GOOGLE_FALLBACK_MODELS;
    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new URL(url).host !== "aiplatform.googleapis.com") throw new Error(`unexpected request to ${url}`);
      return Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
    };

    await generateText({ model: resolveModel("google", "gemini-3.5-flash"), prompt: "ping" });
    assert.equal(seenProjectId, "demo-project");
  });
});
