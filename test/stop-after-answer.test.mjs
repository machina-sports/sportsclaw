import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";

import { answeredThenSavedMemory, sportsclawEngine } from "../dist/engine.js";
import { ensureSportsSkills } from "../dist/schema.js";

// The engine's own low-signal heuristic, not a stub.
const engine = Object.create(sportsclawEngine.prototype);
const isLowSignal = (text) => engine.isLowSignalResponse(text);
const stops = (steps) => answeredThenSavedMemory(steps, isLowSignal);

const ANSWER = "O próximo jogo do Flamengo é na quarta-feira, 2 de dezembro, às 21h30, contra a Chapecoense, no Maracanã.";
const PREAMBLE_140 = "Vou consultar agora a tabela do Brasileirão e o calendário dos clubes para te responder com os dados mais recentes disponíveis, um instante.";
const fetchStep = { text: "", toolCalls: [{ toolName: "football_get_season_standings" }] };
const memoryStep = (text, ...names) => ({ text, toolCalls: names.map((toolName) => ({ toolName })) });

test("the fixtures are what the tests say they are", () => {
  assert.equal(PREAMBLE_140.length, 140);
  assert.equal(isLowSignal(PREAMBLE_140), false, "the heuristic alone lets a 140-character preamble through");
  assert.equal(isLowSignal(ANSWER), false);
});

test("an answer plus memory tools, after a data call, ends the loop", () => {
  assert.equal(stops([fetchStep, memoryStep(ANSWER, "update_fan_profile")]), true);
  assert.equal(stops([fetchStep, memoryStep(ANSWER, "update_fan_profile", "update_context", "update_soul", "reflect", "evolve_strategy")]), true);
});

test("a preamble of 140 characters plus a memory tool does not end the loop: the data tools can still follow", () => {
  assert.equal(stops([memoryStep(PREAMBLE_140, "update_context")]), false);
});

test("it does not end on: no tools, filler text, a data tool in the step, or a bare data step", () => {
  assert.equal(stops([]), false);
  assert.equal(stops([fetchStep, { text: ANSWER, toolCalls: [] }]), false);
  assert.equal(stops([fetchStep, memoryStep("Perfil atualizado!", "update_fan_profile")]), false);
  assert.equal(stops([fetchStep, memoryStep("", "update_fan_profile")]), false);
  assert.equal(stops([fetchStep, memoryStep(ANSWER, "update_fan_profile", "football_get_season_standings")]), false);
  assert.equal(stops([fetchStep]), false);
});

// Drives the real SDK loop with the real predicate.
async function run(script) {
  let calls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      const step = script[calls++];
      return {
        content: [
          ...(step.text ? [{ type: "text", text: step.text }] : []),
          ...step.tools.map((name, i) => ({ type: "tool-call", toolCallId: `c${calls}-${i}`, toolName: name, input: "{}" })),
        ],
        finishReason: { unified: step.tools.length ? "tool-calls" : "stop", raw: "x" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  });
  const ran = [];
  const mk = (name) => tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => { ran.push(name); return "ok"; } });
  const tools = Object.fromEntries(["update_context", "update_fan_profile", "football_get_season_standings"].map((n) => [n, mk(n)]));
  const result = await generateText({
    model, tools, prompt: "q",
    stopWhen: [stepCountIs(10), ({ steps }) => stops(steps)],
  });
  return { calls, ran, text: result.text };
}

test("loop: fetch, then answer with memory tools -> 2 model calls, the memory tool still ran", async () => {
  const { calls, ran, text } = await run([
    { text: "", tools: ["football_get_season_standings"] },
    { text: ANSWER, tools: ["update_fan_profile"] },
    { text: "Perfil atualizado!", tools: [] },
  ]);
  assert.equal(calls, 2);
  assert.deepEqual(ran, ["football_get_season_standings", "update_fan_profile"]);
  assert.equal(text, ANSWER);
});

test("loop: a 140-character preamble with a memory tool, then the fetch, then the answer -> the answer wins", async () => {
  const { calls, text } = await run([
    { text: PREAMBLE_140, tools: ["update_context"] },
    { text: "", tools: ["football_get_season_standings"] },
    { text: ANSWER, tools: [] },
  ]);
  assert.equal(calls, 3);
  assert.equal(text, ANSWER);
});

test("ensureSportsSkills probes Python once when sports-skills (with F1) is installed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "py-"));
  const log = join(dir, "calls.log");
  const python = join(dir, "python3");
  writeFileSync(python, `#!/bin/sh\necho "$2" | head -1 >> "${log}"\ncase "$2" in *sys.version_info*) echo 3.12.0;; esac\nexit 0\n`);
  chmodSync(python, 0o755);
  assert.equal(await ensureSportsSkills({ pythonPath: python }), true);
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(calls.filter((c) => c.startsWith("import sys")).length, 1, "the version check");
  assert.equal(calls.filter((c) => c.includes("sports_skills")).length, 1, `one sports_skills probe, got: ${calls}`);
});
