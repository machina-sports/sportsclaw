// The web tools wait for the sports data tools, unless a decision model says
// none of them carries what the question needs; web results ask for citations.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { sportsclawEngine } from "../dist/index.js";
import {
  CITATION_RULE, COVERAGE_QUESTION, COVERED_THRESHOLD, DATA_TOOLS_FIRST_MESSAGE, decideCoverage, toolCatalog,
} from "../dist/web-coverage.js";
import { cacheSet } from "../dist/web-search.js";

const fake = (result) => {
  const calls = [];
  return { calls, client: { decide: async (request) => { calls.push(request); return result; } } };
};
const ok = (noul) => ({ ok: true, model: "gemini-decision-1", answers: { covered: { type: "noul", noul } }, receipt: {} });
const TOOLS = [{ name: "nfl_get_standings", description: "Season standings. Includes ties." }];

describe("coverage decision", () => {
  it("asks one question about the question and the offered tools", async () => {
    const { calls, client } = fake(ok(0.9));
    assert.equal(await decideCoverage("Who leads the AFC East?", TOOLS, { client }), true);
    assert.equal(calls[0].questions.covered, COVERAGE_QUESTION);
    assert.deepEqual(calls[0].state, { question: "Who leads the AFC East?", data_tools: "nfl_get_standings: Season standings." });
  });

  it("opens the web when the tools do not cover the question, or none are offered", async () => {
    assert.equal(await decideCoverage("Who won the Heisman vote?", TOOLS, { client: fake(ok(COVERED_THRESHOLD - 0.01)).client }), false);
    assert.equal(await decideCoverage("anything", [], { client: fake(ok(0.9)).client }), false);
  });

  it("returns null without a decision model or an answer, so data tools come first", async () => {
    assert.equal(await decideCoverage("q", TOOLS, { env: {} }), null);
    for (const result of [{ ok: false, reasonCode: "timeout", receipt: {} }, { ok: true, answers: {}, receipt: {} }]) {
      assert.equal(await decideCoverage("q", TOOLS, { client: fake(result).client }), null);
    }
  });

  it("keeps the tool list within the state limit", () => {
    const many = Array.from({ length: 2_000 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(300) }));
    assert.ok(toolCatalog(many).length <= 24_000);
  });
});

describe("web tools in a turn", () => {
  const engineWith = async (coverage) => {
    const engine = new sportsclawEngine({ rootDir: mkdtempSync(join(tmpdir(), "sc-cov-")) });
    engine.registry.injectSchema({ sport: "demo", version: "1", tools: [{ name: "demo_get_table", description: "Table", command: "get_table",
      parameters: { type: "object", properties: {} } }] }, true);
    engine._webCoverage = async () => coverage;
    return engine;
  };
  const env = { XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), "sc-cov-cache-")) };
  const saved = { ...process.env };
  const withEnv = async (fn) => {
    for (const k of ["TYPESAFE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "SPORTSCLAW_SEARXNG_URL", "SPORTSCLAW_WEB_SEARCH"]) delete process.env[k];
    Object.assign(process.env, env);
    try { return await fn(); } finally { process.env = saved; }
  };

  it("refuses the web before any data tool when the tools cover the question or no decision was made", async () => {
    await withEnv(async () => {
      for (const coverage of [true, null]) {
        const tools = (await engineWith(coverage)).buildTools(undefined, new Map());
        assert.equal((await tools.web_search.execute({ query: "standings" })).message, DATA_TOOLS_FIRST_MESSAGE);
        assert.equal((await tools.web_fetch.execute({ url: "https://example.com" })).message, DATA_TOOLS_FIRST_MESSAGE);
      }
    });
  });

  it("searches after a data tool was tried, or at once when no tool covers the question, and asks for citations", async () => {
    await withEnv(async () => {
      await cacheSet("search", "|heisman voting", { found: true, query: "heisman voting", backends: ["searxng"], searched_at: "x",
        results: [{ title: "Heisman", url: "https://heisman.com/vote", snippet: "Final voting", source: "searxng" }] }, env);
      const open = (await engineWith(false)).buildTools(undefined, new Map());
      const direct = await open.web_search.execute({ query: "Heisman voting" });
      assert.equal(direct.found, true);
      assert.equal(direct.citation_rule, CITATION_RULE);

      const held = (await engineWith(true)).buildTools(undefined, new Map());
      await held.demo_get_table.execute({}).catch(() => {});
      assert.equal((await held.web_search.execute({ query: "Heisman voting" })).found, true);
    });
  });
});
