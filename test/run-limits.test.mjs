// --no-tools and --max-turns (#199): CLI parsing and the real run() path.
// The engine runs in an isolated process with a mock model; tool construction,
// MCP init and the system prompt are fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as cli from "../dist/index.js";
import { DEFAULT_CONFIG } from "../dist/types.js";

test("takeRunLimits parses --no-tools and --max-turns and removes them from args", () => {
  const args = ["which", "--no-tools", "source", "--max-turns", "3", "fits"];
  assert.deepEqual(cli.takeRunLimits(args), { noTools: true, maxTurns: 3 });
  assert.deepEqual(args, ["which", "source", "fits"]);

  const plain = ["Lakers", "score", "--user", "u1"];
  assert.deepEqual(cli.takeRunLimits(plain), { noTools: false });
  assert.deepEqual(plain, ["Lakers", "score", "--user", "u1"], "calls without the flags are unchanged");

  assert.deepEqual(cli.takeRunLimits(["q", "--max-turns", String(DEFAULT_CONFIG.maxTurns)]), {
    noTools: false,
    maxTurns: DEFAULT_CONFIG.maxTurns,
  });
});

test("takeRunLimits rejects a missing, malformed or too-high --max-turns", () => {
  for (const bad of [
    ["q", "--max-turns"],
    ["q", "--max-turns", "0"],
    ["q", "--max-turns", "-1"],
    ["q", "--max-turns", "2.5"],
    ["q", "--max-turns", "three"],
    ["q", "--max-turns", "--verbose"],
    ["q", "--max-turns", String(DEFAULT_CONFIG.maxTurns + 1)],
    ["q", "--max-turns", "2", "--max-turns", "3"],
  ]) {
    assert.throws(() => cli.takeRunLimits([...bad]), /--max-turns/, JSON.stringify(bad));
  }
});

const engineUrl = new URL("../dist/engine.js", import.meta.url).href;
const typesUrl = new URL("../dist/types.js", import.meta.url).href;
const aiUrl = import.meta.resolve("ai");
const aiTestUrl = import.meta.resolve("ai/test");

/** Run `body` in a child process with a temp HOME and no credential-like env. */
function runIsolated(body) {
  const home = mkdtempSync(join(tmpdir(), "run-limits-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key) && !/^(SPORTSCLAW|MACHINA)_/.test(key)));
  env.HOME = home;
  env.SPORTSCLAW_MEMORY_BACKEND = "file";
  const code = `
    import assert from 'node:assert/strict';
    const { sportsclawEngine } = await import(${JSON.stringify(engineUrl)});
    const { DEFAULT_CONFIG } = await import(${JSON.stringify(typesUrl)});
    const { tool, jsonSchema } = await import(${JSON.stringify(aiUrl)});
    const { MockLanguageModelV3 } = await import(${JSON.stringify(aiTestUrl)});
    const usage = {inputTokens:{total:10},outputTokens:{total:5},totalTokens:{total:15},reasoningTokens:{total:undefined}};

    // A model that always answers with text and, when it is offered tools, also calls one.
    function harness(config) {
      const counts = {executed:[], calls:[]};
      const model = new MockLanguageModelV3({doGenerate: async (options) => {
        const offered = (options.tools ?? []).map((t) => t.name);
        counts.calls.push({offered, router: JSON.stringify(options.prompt).includes('You route sports queries')});
        const content = [{type:'text', text:'PLAN_REPLY'}];
        if (offered.includes('nba_get_scores')) {
          content.push({type:'tool-call', toolCallId:'c' + counts.calls.length, toolName:'nba_get_scores', input:'{}'});
        }
        return {content, finishReason:{unified:content.length > 1 ? 'tool-calls' : 'stop', raw:undefined}, usage, warnings:[]};
      }});
      const skills = ['nba','nfl'];
      const specs = skills.map((skill) => ({name:skill + '_get_scores', description:'scores', parameters:{}}));
      const engine = Object.create(sportsclawEngine.prototype);
      engine.config = {...DEFAULT_CONFIG, ...config};
      engine.messages = [];
      engine.mainModel = model;
      engine.mainModelId = 'synthetic-main-model';
      engine.registry = {getInstalledSkills:() => skills, getAllToolSpecs:() => specs,
        getSkillName:(name) => skills.includes(name.split('_')[0]) ? name.split('_')[0] : undefined};
      engine.mcpManager = {serverCount:0, setUserId(){}, getToolSpecs:() => [], getMachinaLoopServer:() => undefined};
      engine.initAsync = async () => {};
      engine.buildSystemPrompt = () => 'SYNTHETIC_MAIN_SYSTEM';
      engine.buildTools = () => Object.fromEntries(['nba_get_scores', 'nfl_get_scores', 'web_search', 'mcp__pod__lookup'].map((name) =>
        [name, tool({description:name, inputSchema:jsonSchema({type:'object', properties:{}}),
          execute:async () => { counts.executed.push(name); return 'TOOL_RAN'; }})]));
      return {engine, counts};
    }
    ${body}
  `;
  try {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 30000 });
    return JSON.parse(output.trim().split("\n").at(-1));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("an empty tool allowlist (--no-tools) offers no tools and skips the router call", () => {
  const result = runIsolated(`
    const {engine, counts} = harness({toolAllowlist: []});
    const answer = await engine.run('Which data source fits: Lakers last 5 games?');
    assert.match(answer, /PLAN_REPLY/);
    assert.deepEqual(counts.executed, [], 'no tool may run');
    assert.ok(counts.calls.length >= 1, 'the main model answered');
    assert.ok(counts.calls.every((c) => c.offered.length === 0), 'no call is offered any tool');
    assert.ok(counts.calls.every((c) => !c.router), 'no routing model call');

    // Control: the same run with tools routes first and offers data tools.
    const full = harness({});
    await full.engine.run('Which data source fits: Lakers last 5 games?');
    assert.ok(full.counts.calls.some((c) => c.offered.length > 0), 'control run offers tools');
    console.log(JSON.stringify({calls: counts.calls.length, controlRouted: full.counts.calls.some((c) => c.router)}));
  `);
  assert.equal(result.controlRouted, true, "the control run does call the router");
});

test("maxTurns caps the number of model steps", () => {
  const result = runIsolated(`
    // One allowlisted sport: no routing, and the model calls its tool every step.
    const {engine, counts} = harness({maxTurns: 2, toolAllowlist: ['nba_get_scores']});
    await engine.run('Lakers last 5 games');
    const main = counts.calls.filter((c) => !c.router && c.offered.includes('nba_get_scores'));
    console.log(JSON.stringify({mainSteps: main.length, executed: counts.executed.length}));
  `);
  assert.equal(result.mainSteps, 2, "the tool loop stops after two steps");
  assert.equal(result.executed, 2);
});
