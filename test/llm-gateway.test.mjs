import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateText } from "ai";
import {
  resolveGatewaySettings, gatewayModelId, gatewayFallbacks, mergeGatewayOptions,
} from "../dist/llm-gateway.js";
import { resolveModel } from "../dist/llm-providers.js";

test("settings: off unless SPORTSCLAW_LLM_GATEWAY=vercel", () => {
  assert.equal(resolveGatewaySettings({ AI_GATEWAY_API_KEY: "k" }), undefined);
});

test("settings: missing key warns once and falls back to direct", () => {
  const warns = [];
  assert.equal(resolveGatewaySettings({ SPORTSCLAW_LLM_GATEWAY: "vercel" }, (m) => warns.push(m)), undefined);
  assert.equal(warns.length, 1);
  assert.doesNotMatch(warns[0], /k=/);
});

test("settings: parses fallbacks and order, dropping invalid entries", () => {
  const s = resolveGatewaySettings({
    SPORTSCLAW_LLM_GATEWAY: "Vercel", AI_GATEWAY_API_KEY: "k",
    SPORTSCLAW_GATEWAY_FALLBACK_MODELS: "gemini-b, google/gemini-c, bad id, anthropic/claude-x",
    SPORTSCLAW_GATEWAY_PROVIDER_ORDER: "vertex, google, bad/x",
  });
  assert.deepEqual(s.fallbackModels, ["gemini-b", "google/gemini-c", "anthropic/claude-x"]);
  assert.deepEqual(s.order, ["vertex", "google"]);
});

test("ids: bare ids get the provider prefix; primary is not its own fallback", () => {
  assert.equal(gatewayModelId("google", "gemini-a"), "google/gemini-a");
  assert.equal(gatewayModelId("google", "anthropic/claude-x"), "anthropic/claude-x");
  assert.deepEqual(gatewayFallbacks("google", "google/gemini-a", ["gemini-a", "gemini-b", "google/gemini-b"]), ["google/gemini-b"]);
});

test("merge: per-call gateway options win and other provider options are kept", () => {
  const out = mergeGatewayOptions(
    { providerOptions: { google: { thinkingConfig: { thinkingBudget: 0 } }, gateway: { order: ["google"] } } },
    { models: ["google/gemini-b"], order: ["vertex"] },
  );
  assert.deepEqual(out.providerOptions, {
    google: { thinkingConfig: { thinkingBudget: 0 } },
    gateway: { models: ["google/gemini-b"], order: ["google"] },
  });
  const same = { prompt: [] };
  assert.equal(mergeGatewayOptions(same, { models: [], order: [] }), same);
});

test("resolveModel routes google through the gateway with fallbacks, order and provider options", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        content: [{ type: "text", text: "OK" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  Object.assign(process.env, {
    SPORTSCLAW_LLM_GATEWAY: "vercel",
    AI_GATEWAY_API_KEY: "test-gateway-key",
    SPORTSCLAW_GATEWAY_BASE_URL: `http://127.0.0.1:${server.address().port}/v3/ai`,
    SPORTSCLAW_GATEWAY_FALLBACK_MODELS: "gemini-b,anthropic/claude-x",
    SPORTSCLAW_GATEWAY_PROVIDER_ORDER: "vertex,google",
  });
  const model = resolveModel("google", "gemini-a");
  const r = await generateText({
    model, prompt: "hi", maxRetries: 0,
    providerOptions: { google: { thinkingConfig: { thinkingBudget: 128 } } },
  });
  assert.equal(r.text, "OK");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/v3/ai/language-model");
  assert.equal(seen[0].headers["ai-language-model-id"], "google/gemini-a");
  assert.equal(seen[0].headers.authorization, "Bearer test-gateway-key");
  assert.deepEqual(seen[0].body.providerOptions.gateway, { models: ["google/gemini-b", "anthropic/claude-x"], order: ["vertex", "google"] });
  assert.deepEqual(seen[0].body.providerOptions.google, { thinkingConfig: { thinkingBudget: 128 } });
});

test("resolveModel stays direct when the gateway is off", () => {
  const saved = process.env.SPORTSCLAW_LLM_GATEWAY;
  delete process.env.SPORTSCLAW_LLM_GATEWAY;
  try {
    const m = resolveModel("google", "gemini-a");
    assert.match(String(m.provider), /^google/);
  } finally { if (saved !== undefined) process.env.SPORTSCLAW_LLM_GATEWAY = saved; }
});

test("provider gateway: any creator/model, full-id fallbacks only, one key", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        content: [{ type: "text", text: "OK" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  delete process.env.SPORTSCLAW_LLM_GATEWAY;
  Object.assign(process.env, {
    SPORTSCLAW_PROVIDER: "gateway",
    AI_GATEWAY_API_KEY: "test-gateway-key",
    SPORTSCLAW_GATEWAY_BASE_URL: `http://127.0.0.1:${server.address().port}/v3/ai`,
    SPORTSCLAW_GATEWAY_FALLBACK_MODELS: "openai/gpt-oss-120b,bare-id,deepseek/deepseek-v4.1-flash-1017,anthropic/claude-haiku-5.5",
    SPORTSCLAW_GATEWAY_PROVIDER_ORDER: "cerebras,groq",
  });
  const r = await generateText({ model: resolveModel("gateway", "deepseek/deepseek-v4.1-flash-1017"), prompt: "hi", maxRetries: 0 });
  assert.equal(r.text, "OK");
  assert.equal(seen[0].headers["ai-language-model-id"], "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(seen[0].headers.authorization, "Bearer test-gateway-key");
  assert.deepEqual(seen[0].body.providerOptions.gateway, {
    models: ["openai/gpt-oss-120b", "anthropic/claude-haiku-5.5"],
    order: ["cerebras", "groq"],
  });
  // With the gateway provider, roles still on google/anthropic/openai also go through the gateway.
  const g = resolveModel("google", "gemini-3.5-flash");
  assert.doesNotMatch(String(g.provider), /^google/);
});

test("provider gateway: needs the key and a creator/model id", () => {
  const saved = { ...process.env };
  try {
    delete process.env.AI_GATEWAY_API_KEY;
    assert.throws(() => resolveModel("gateway", "deepseek/deepseek-v4.1-flash-1017"), /AI_GATEWAY_API_KEY/);
    process.env.AI_GATEWAY_API_KEY = "k";
    assert.throws(() => resolveModel("gateway", "gemini-3.5-flash"), /creator\/model/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("buildProviderOptions: gateway sends one reasoning entry per creator namespace", async () => {
  const { buildProviderOptions } = await import("../dist/types.js");
  assert.equal(buildProviderOptions("gateway", 0), undefined);
  assert.deepEqual(buildProviderOptions("gateway", 2048), {
    anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } },
    openai: { reasoningEffort: "low" },
    google: { thinkingConfig: { thinkingBudget: 2048 } },
  });
});
