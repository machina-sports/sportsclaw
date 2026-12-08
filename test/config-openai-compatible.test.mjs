/**
 * `sportsclaw config` — the openai-compatible provider step (#169).
 *
 * The wizard step runs in a child process with HOME pointed at a temp dir, so
 * it reads and writes a throwaway ~/.sportsclaw/.env. Prompts and fetch are
 * stubbed; nothing touches the network.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listCompatibleModels } from "../dist/openai-compatible.js";

// ---------------------------------------------------------------------------
// listCompatibleModels
// ---------------------------------------------------------------------------

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    return await fn(base);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("listCompatibleModels", () => {
  it("returns the server's model ids, sorted and deduplicated, with the bearer key", async () => {
    const seen = [];
    await withServer(
      (req, res) => {
        seen.push({ url: req.url, auth: req.headers.authorization });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [{ id: "zeta" }, { id: "alpha" }, { id: "zeta" }, { id: "" }, {}] }));
      },
      async (base) => {
        assert.deepEqual(await listCompatibleModels(base, "test-key"), ["alpha", "zeta"]);
        assert.deepEqual(await listCompatibleModels(base), ["alpha", "zeta"]);
      },
    );
    assert.equal(seen[0].url, "/v1/models");
    assert.equal(seen[0].auth, "Bearer test-key");
    assert.equal(seen[1].auth, undefined, "no Authorization header without a key");
  });

  it("returns [] when the server does not list models", async () => {
    await withServer(
      (req, res) => {
        res.statusCode = 404;
        res.end("not found");
      },
      async (base) => assert.deepEqual(await listCompatibleModels(base), []),
    );
    await withServer(
      (req, res) => res.end("not json"),
      async (base) => assert.deepEqual(await listCompatibleModels(base), []),
    );
    await withServer(
      (req, res) => res.end(JSON.stringify({ models: ["a"] })),
      async (base) => assert.deepEqual(await listCompatibleModels(base), []),
    );
  });

  it("returns [] when the server is unreachable or slow", async () => {
    const unreachable = await withServer((req, res) => res.end(), async (base) => base);
    assert.deepEqual(await listCompatibleModels(unreachable), []);
    await withServer(
      () => { /* never answers */ },
      async (base) => assert.deepEqual(await listCompatibleModels(base, undefined, { timeoutMs: 50 }), []),
    );
  });
});

// ---------------------------------------------------------------------------
// configureOpenAICompatible (wizard step)
// ---------------------------------------------------------------------------

/**
 * Run the wizard step in a child process. `answers` drives the stub prompts:
 *   text:     answers for successive p.text calls (base URL, then model id)
 *   password: the key typed (or "" for none)
 *   confirm:  the answer to "keep existing key?"
 *   select:   the model picked from the server's list
 *   models:   what GET {base}/models returns (array of ids), or null for a 404
 */
function runWizard(home, savedConfig, answers, extraEnv = {}) {
  const script = `
    const { configureOpenAICompatible } = await import('./dist/config.js');
    const answers = JSON.parse(process.env.WIZARD_ANSWERS);
    const calls = [];
    const texts = [...answers.text];
    const ui = {
      text: async (opts) => {
        const value = texts.shift();
        calls.push({ kind: 'text', message: opts.message, initialValue: opts.initialValue,
                     invalid: opts.validate ? [opts.validate('ftp://host/v1') ?? null, opts.validate('') ?? null] : null });
        return value;
      },
      password: async (opts) => { calls.push({ kind: 'password', message: opts.message }); return answers.password; },
      confirm: async (opts) => { calls.push({ kind: 'confirm', message: opts.message }); return answers.confirm; },
      select: async (opts) => {
        calls.push({ kind: 'select', options: opts.options.map((o) => o.value), initialValue: opts.initialValue });
        return answers.select;
      },
      isCancel: () => false,
      cancel: () => { throw new Error('cancelled'); },
      log: { info: () => {}, warn: (m) => calls.push({ kind: 'warn', message: m }) },
    };
    const fakeFetch = async (url, init) => {
      calls.push({ kind: 'fetch', url, auth: init?.headers?.authorization ?? null });
      if (answers.models === null) return new Response('nope', { status: 404 });
      return Response.json({ data: answers.models.map((id) => ({ id })) });
    };
    const result = await configureOpenAICompatible(JSON.parse(process.env.WIZARD_SAVED), ui, fakeFetch);
    console.log(JSON.stringify({ result, calls }));
  `;
  const env = { ...process.env, HOME: home, WIZARD_ANSWERS: JSON.stringify(answers), WIZARD_SAVED: JSON.stringify(savedConfig), ...extraEnv };
  for (const key of ["OPENAI_COMPATIBLE_BASE_URL", "OPENAI_COMPATIBLE_API_KEY", "OPENAI_API_KEY", "SPORTSCLAW_PROVIDER", "SPORTSCLAW_MODEL"]) {
    if (!(key in extraEnv)) delete env[key];
  }
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env,
    encoding: "utf-8",
  });
  return JSON.parse(stdout.trim().split("\n").pop());
}

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "sportsclaw-compat-wizard-"));
  mkdirSync(join(home, ".sportsclaw"), { recursive: true });
  return home;
}

const envFile = (home) => readFileSync(join(home, ".sportsclaw", ".env"), "utf-8");

describe("configureOpenAICompatible", () => {
  it("saves the base URL, offers the server's models and keeps the key out of OPENAI_API_KEY", () => {
    const home = tempHome();
    try {
      const { result, calls } = runWizard(home, {}, {
        text: ["http://localhost:8000/v1/"],
        password: "compat-test-key",
        select: "meta/llama-3.3-70b-instruct",
        models: ["meta/llama-3.3-70b-instruct", "mistral-small"],
      });
      assert.deepEqual(result, {
        provider: "openai-compatible",
        model: "meta/llama-3.3-70b-instruct",
        apiKey: "compat-test-key",
      });

      // The base URL prompt validates with normalizeCompatibleBaseUrl.
      const baseCall = calls.find((c) => c.kind === "text");
      assert.match(baseCall.invalid[0], /must use http or https/);
      assert.match(baseCall.invalid[1], /requires OPENAI_COMPATIBLE_BASE_URL/);

      // Models come from GET {base}/models with the key as a bearer token.
      const fetchCall = calls.find((c) => c.kind === "fetch");
      assert.equal(fetchCall.url, "http://localhost:8000/v1/models");
      assert.equal(fetchCall.auth, "Bearer compat-test-key");
      const select = calls.find((c) => c.kind === "select");
      assert.deepEqual(select.options.slice(0, 2), ["meta/llama-3.3-70b-instruct", "mistral-small"]);

      const env = envFile(home);
      assert.match(env, /^OPENAI_COMPATIBLE_BASE_URL=http:\/\/localhost:8000\/v1$/m);
      assert.doesNotMatch(env, /OPENAI_API_KEY=/);
      assert.doesNotMatch(env, /compat-test-key/, "the key is saved in config.json, not .env, unless .env already had it");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("asks for a required model id when the server lists none, and accepts no key", () => {
    const home = tempHome();
    try {
      const { result, calls } = runWizard(home, {}, {
        text: ["http://127.0.0.1:11434/v1", "llama3.2"],
        password: "",
        models: null,
      });
      assert.deepEqual(result, { provider: "openai-compatible", model: "llama3.2", apiKey: "" });
      assert.equal(calls.find((c) => c.kind === "fetch").auth, null);
      assert.ok(!calls.some((c) => c.kind === "select"));
      const modelPrompt = calls.filter((c) => c.kind === "text")[1];
      assert.equal(modelPrompt.initialValue, "", "no default model id");
      assert.equal(modelPrompt.invalid[1], "Model id is required.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps an existing key and rewrites a stale one in .env", () => {
    const home = tempHome();
    try {
      writeFileSync(
        join(home, ".sportsclaw", ".env"),
        "OPENAI_API_KEY=real-openai-placeholder\nOPENAI_COMPATIBLE_API_KEY=old-compat-key\n",
      );
      const { result, calls } = runWizard(
        home,
        { provider: "openai-compatible", model: "mistral-small", apiKey: "saved-compat-key" },
        { text: ["https://nim.example.test/v1"], confirm: true, select: "mistral-small", models: ["mistral-small"] },
      );
      assert.equal(result.apiKey, "saved-compat-key");
      assert.ok(calls.some((c) => c.kind === "confirm"));
      assert.ok(!calls.some((c) => c.kind === "password"));
      assert.equal(calls.find((c) => c.kind === "select").initialValue, "mistral-small");

      const env = envFile(home);
      assert.match(env, /^OPENAI_COMPATIBLE_API_KEY=saved-compat-key$/m);
      assert.match(env, /^OPENAI_API_KEY=real-openai-placeholder$/m, "OPENAI_API_KEY is left alone");
      assert.match(env, /^OPENAI_COMPATIBLE_BASE_URL=https:\/\/nim\.example\.test\/v1$/m);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("resolves to the openai-compatible key env var once saved", () => {
    const home = tempHome();
    try {
      writeFileSync(
        join(home, ".sportsclaw", "config.json"),
        JSON.stringify({ provider: "openai-compatible", model: "llama3.2", apiKey: "compat-test-key" }),
      );
      writeFileSync(join(home, ".sportsclaw", ".env"), "OPENAI_COMPATIBLE_BASE_URL=http://127.0.0.1:11434/v1\n");
      const env = { ...process.env, HOME: home };
      for (const key of ["OPENAI_COMPATIBLE_BASE_URL", "OPENAI_COMPATIBLE_API_KEY", "OPENAI_API_KEY", "SPORTSCLAW_PROVIDER", "SPORTSCLAW_MODEL"]) {
        delete env[key];
      }
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          "const { applyConfigToEnv } = await import('./dist/config.js'); applyConfigToEnv(); " +
            "console.log(JSON.stringify({ compat: process.env.OPENAI_COMPATIBLE_API_KEY ?? null, openai: process.env.OPENAI_API_KEY ?? null, base: process.env.OPENAI_COMPATIBLE_BASE_URL ?? null }));",
        ],
        { cwd: process.cwd(), env, encoding: "utf-8" },
      );
      assert.deepEqual(JSON.parse(out), {
        compat: "compat-test-key",
        openai: null,
        base: "http://127.0.0.1:11434/v1",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
