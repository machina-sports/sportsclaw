import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolveGoogleFallbackSettings, withGoogleFallback } from "../dist/google-fallback.js";

// The attempt timer is unref'd (a real socket keeps the loop alive); hold the loop open for mocks.
let keepAlive;
before(() => { keepAlive = setInterval(() => {}, 1000); });
after(() => clearInterval(keepAlive));

const URL_A = "https://generativelanguage.googleapis.com/v1beta/models/gemini-a:generateContent";
const ok = (body = "{}") => new Response(body, { status: 200 });
const busy = () => new Response('{"error":{"code":503}}', { status: 503 });

test("settings: nothing configured -> undefined", () => {
  assert.equal(resolveGoogleFallbackSettings({}), undefined);
});

test("settings: fallbacks get a default attempt timeout and invalid ids are dropped", () => {
  const s = resolveGoogleFallbackSettings({ SPORTSCLAW_GOOGLE_FALLBACK_MODELS: " gemini-b , bad/id, gemini-c " });
  assert.deepEqual(s, { fallbackModels: ["gemini-b", "gemini-c"], attemptTimeoutMs: 45000 });
  const t = resolveGoogleFallbackSettings({ SPORTSCLAW_GOOGLE_ATTEMPT_TIMEOUT_MS: "1000" });
  assert.deepEqual(t, { fallbackModels: [], attemptTimeoutMs: 1000 });
});

test("503 on primary falls back to the next model with the same body", async () => {
  const seen = [];
  const base = async (url, init) => { seen.push([url, init.body]); return url.includes("gemini-a") ? busy() : ok('{"x":1}'); };
  const events = [];
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 1000 }, base, (e) => events.push(e));
  const res = await f(URL_A, { method: "POST", body: "{\"q\":1}" });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"x":1}');
  assert.equal(seen[1][0], URL_A.replace("gemini-a", "gemini-b"));
  assert.equal(seen[1][1], "{\"q\":1}");
  assert.deepEqual(events, [{ from: "gemini-a", to: "gemini-b", reason: "HTTP 503" }]);
});

test("stream URLs keep their method and query", async () => {
  const seen = [];
  const base = async (url) => { seen.push(url); return url.includes("gemini-a") ? busy() : ok(); };
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 1000 }, base, () => {});
  await f("https://x/v1beta/models/gemini-a:streamGenerateContent?alt=sse", { method: "POST", body: "{}" });
  assert.equal(seen[1], "https://x/v1beta/models/gemini-b:streamGenerateContent?alt=sse");
});

test("a stalled attempt times out and falls back", async () => {
  const base = (url, init) => url.includes("gemini-a")
    ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))
    : Promise.resolve(ok());
  const events = [];
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 50 }, base, (e) => events.push(e));
  const t = Date.now();
  const res = await f(URL_A, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t < 2000);
  assert.equal(events[0].reason, "attempt timeout");
});

test("last model's 503 is returned as-is; non-retryable status is not retried", async () => {
  let calls = 0;
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 1000 }, async () => { calls++; return busy(); }, () => {});
  assert.equal((await f(URL_A, { body: "{}" })).status, 503);
  assert.equal(calls, 2);
  calls = 0;
  const g = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 1000 }, async () => { calls++; return new Response("", { status: 400 }); }, () => {});
  assert.equal((await g(URL_A, { body: "{}" })).status, 400);
  assert.equal(calls, 1);
});

test("caller abort is not masked by a fallback", async () => {
  const ac = new AbortController();
  let calls = 0;
  const base = (url, init) => { calls++; return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))); };
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 5000 }, base, () => {});
  const p = f(URL_A, { body: "{}", signal: ac.signal });
  setTimeout(() => ac.abort(new Error("user cancel")), 20);
  await assert.rejects(p, /user cancel/);
  assert.equal(calls, 1);
});

test("non-model URLs pass through", async () => {
  let seen;
  const f = withGoogleFallback({ fallbackModels: ["gemini-b"], attemptTimeoutMs: 1000 }, async (u) => { seen = u; return ok(); }, () => {});
  await f("https://x/upload/v1beta/files", {});
  assert.equal(seen, "https://x/upload/v1beta/files");
});
