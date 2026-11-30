import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateText, stepCountIs, tool, jsonSchema } from "ai";
import { MockLanguageModelV3 } from "ai/test";

import { isBookkeepingStep } from "../dist/engine.js";

const call = (toolName) => ({ toolName });

test("isBookkeepingStep: only memory tools count, and a mixed or empty step does not", () => {
  assert.equal(isBookkeepingStep(undefined), false);
  assert.equal(isBookkeepingStep({ toolCalls: [] }), false);
  assert.equal(isBookkeepingStep({ toolCalls: [call("update_fan_profile"), call("update_context")] }), true);
  assert.equal(isBookkeepingStep({ toolCalls: [call("update_fan_profile"), call("football_get_standings")] }), false);
});

test("a step with the answer plus memory tools ends the loop without another model call", async () => {
  let calls = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      calls++;
      return {
        content: calls === 1
          ? [{ type: "text", text: "Flamengo lidera com 81 pontos, seguido do Palmeiras com 74." },
             { type: "tool-call", toolCallId: "c1", toolName: "update_fan_profile", input: "{}" }]
          : [{ type: "text", text: "Perfil atualizado!" }],
        finishReason: { unified: calls === 1 ? "tool-calls" : "stop", raw: "x" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  });
  const tools = { update_fan_profile: tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => "ok" }) };
  const stop = ({ steps }) => isBookkeepingStep(steps.at(-1)) && steps.at(-1).text.trim().length > 0;
  const result = await generateText({ model, tools, prompt: "q", stopWhen: [stepCountIs(5), stop] });
  assert.equal(calls, 1);
  assert.match(result.text, /^Flamengo lidera/);
});

test("the main loop stops through isBookkeepingStep and skips low-signal text (source check)", () => {
  const source = readFileSync(new URL("../dist/engine.js", import.meta.url), "utf8");
  assert.match(source, /isBookkeepingStep\(last\) && !this\.isLowSignalResponse\(last\.text\)/);
});
