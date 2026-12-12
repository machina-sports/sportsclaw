// Sports Agent Bench v1: the routed main loop re-sent a 23k-char system prompt
// on every step: 7k chars listed all 291 tool names although 23 were offered,
// and 4k chars of skill guides covered every installed sport (Kalshi, March
// Madness brackets) for an NFL question.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { buildSystemPrompt } from "../dist/prompts/system.js";

function context(overrides = {}) {
  return {
    packageVersion: "test", provider: "anthropic", modelId: "test",
    routingMaxSkills: 2, routingAllowSpillover: 0, allowTrading: false, skipFanProfile: true,
    installedSports: ["nfl", "cbb", "kalshi", "football"], availableSports: [],
    toolSpecs: [], mcpManager: {
      getServerDescriptions: () => new Map(), getPodCapabilities: () => new Map(),
      getMachinaLoopServer: () => undefined, getMachinaServerName: () => undefined,
    },
    discordConfigured: false, discordPrefix: "!", hasMemory: false, diskSkillGuides: [],
    userPrompt: "Who won the AFC Championship?", selectedSkills: [], ...overrides,
  };
}

describe("skill guides follow the route", () => {
  it("a routed turn gets only its skills' guides", () => {
    const routed = buildSystemPrompt(context({ selectedSkills: ["nfl"] }));
    assert.doesNotMatch(routed, /March Madness/);
    assert.doesNotMatch(routed, /Kalshi market lookups/);
  });
  it("an unrouted turn keeps every installed skill's guides", () => {
    const unrouted = buildSystemPrompt(context());
    assert.match(unrouted, /March Madness/);
    assert.match(unrouted, /Kalshi market lookups/);
  });
});

describe("grounded figures directive", () => {
  // Self-awareness embeds the wall clock; drop it so two builds compare equal.
  const build = (o) => buildSystemPrompt(context(o)).replace(/^Local (time|date): .*$/gm, "");
  it("default, off and flag produce the identical prompt without the rule", () => {
    const base = build();
    assert.doesNotMatch(base, /## Grounded figures/);
    assert.equal(build({ groundingCheck: "off" }), base);
    assert.equal(build({ groundingCheck: "flag" }), base);
  });
  it("withhold only adds the rule: observed read time, no clock substitution, comparisons, no estimates", () => {
    const base = build();
    const prompt = build({ groundingCheck: "withhold" });
    const block = prompt.split("## Grounded figures\n")[1]?.split("\n## ")[0] ?? "";
    assert.equal(prompt.replace("\n\n## Grounded figures\n" + block, ""), base);
    assert.match(block, /actual source.*read timestamp observed in the evidence/i);
    assert.match(block, /read time is unavailable/i);
    assert.match(block, /never substitute the current clock or a provider event\/update time/i);
    assert.match(block, /earlier sourced figure.*original timestamp.*historical.*fresh/i);
    assert.match(block, /do not state or estimate/i);
    assert.match(block, /no per-number footer/i);
    assert.doesNotMatch(block, /e\.g\./);
  });
});

describe("conversation language", () => {
  it("uses user context rather than forcing the language of an ambiguous turn", () => {
    const prompt = buildSystemPrompt(context({ userPrompt: "Ok?", recentContext: "O Corinthians ainda pode cair?" }));
    const language = prompt.split("## Language\n")[1]?.split("\n## ")[0] ?? "";
    assert.match(language, /mandatory.*language[\s\S]*explicit.*language.*request/i);
    assert.match(language, /explicitly set language preference\. If none, use the language/i);
    assert.match(language, /ambiguous.*(recent|earlier|previous) user/i);
    assert.match(language, /(?:do not|never).*assistant.*tool/i);
    assert.doesNotMatch(language, /exact language/i);
  });
});

describe("team schedule and availability evidence", () => {
  it("keeps recent-game scope, injury uncertainty and clarification on all routes", () => {
    for (const selectedSkills of [[], ["nba"]]) {
      const prompt = buildSystemPrompt(context({ selectedSkills }));
      assert.match(prompt, /omit optional season.*preseason/i);
      assert.match(prompt, /last N.*completed.*newest/i);
      assert.match(prompt, /summaries in parallel.*team_player_paths.*result_ids/i);
      assert.match(prompt, /absent from an injury report.*unconfirmed/i);
      assert.match(prompt, /clarif.*claim.*access/i);
    }
  });
});

describe("forecast grounding", () => {
  it("preserves known market quote provenance on routed and unrouted turns", () => {
    for (const selectedSkills of [[], ["kalshi"], ["markets"]]) {
      const prompt = buildSystemPrompt(context({ selectedSkills, userPrompt: "What did the YES price do between these two readings?" }));
      const grounding = prompt.split("## Forecast Grounding\n")[1]?.split("\n## ")[0] ?? "";
      assert.match(grounding, /market quotes.*venue.*market.*selection.*units.*timestamps.*when known/i);
      assert.match(grounding, /do not invent.*venue.*quote type.*cause/i);
      assert.match(grounding, /never average.*venues/i);
      assert.match(grounding, /one source.*same quote type/i);
    }
  });

  it("keeps the evidence standard on routed and unrouted probability follow-ups", () => {
    for (const selectedSkills of [[], ["football"]]) {
      const prompt = buildSystemPrompt(context({ selectedSkills, userPrompt: "Me de uma porcentagem e análise." }));
      const analysis = prompt.split("## Forecast Grounding\n")[1]?.split("\n## ")[0] ?? "";
      assert.match(analysis, /scenario counts.*not.*probabilities/i);
      assert.match(analysis, /without.*odds.*forecast.*inputs.*don't give a probability/i);
      assert.match(analysis, /explain what can happen.*what information is missing/i);
      assert.match(analysis, /market-implied/i);
      assert.match(analysis, /user-supplied assumptions.*hypothetical/i);
    }
  });
});

describe("status follow-ups", () => {
  it("does not advertise scheduling when no scheduling tool is offered", () => {
    const prompt = buildSystemPrompt(context({ selectedSkills: ["nhl"], toolSpecs: [], userPrompt: "Then what would you actually tell me before puck drop?" }));
    assert.doesNotMatch(prompt, /`schedule_task`|recurring notifications/i);
  });

  it("keeps offered scheduling visible without a second capability claim", () => {
    const prompt = buildSystemPrompt(context({ toolSpecs: [{ name: "schedule_task", description: "Schedule a task", input_schema: {} }] }));
    assert.match(prompt, /## Available Tools\n[\s\S]*\bschedule_task\b/);
    assert.doesNotMatch(prompt.split("## Available Tools")[0], /\bschedule_task\b/);
  });

});

describe("ordinary conversation corrections", () => {
  it("requires acknowledgement and narrow scope outside tool-failure instructions", () => {
    const prompt = buildSystemPrompt(context({userPrompt:"You said previously Real Madrid and Arsenal",recentContext:"Earlier answers contradicted each other about October 27."}));
    const conversation = prompt.split("## Conversation\n")[1]?.split("\n## ")[0] ?? "";
    assert.match(conversation, /earlier assistant answers.*claims.*not.*evidence/i);
    assert.match(conversation, /acknowledg.*earlier error/i);
    assert.match(conversation, /date and competition/i);
    assert.match(conversation, /general slate/i);
    assert.match(conversation, /other competitions/i);
  });
});

describe("the tool list names only offered tools", () => {
  it("the engine passes the offered tools to both prompt builders (source check)", () => {
    const source = readFileSync(new URL("../dist/engine.js", import.meta.url), "utf8");
    assert.match(source, /loopTools \? \{ activeToolNames: loopTools \}/);
    assert.match(source, /agentActiveTools !== undefined \? \{ activeToolNames: agentActiveTools \}/);
    assert.match(source, /spec\.name\.startsWith\("mcp__"\) \|\| offered\.has\(spec\.name\)/);
  });
  it("the prompt lists the specs it is given", () => {
    const prompt = buildSystemPrompt(context({ toolSpecs: [{ name: "nfl_get_scoreboard", description: "", input_schema: {} }] }));
    assert.match(prompt, /\*\*Python skills:\*\* nfl_get_scoreboard\n/);
  });
});
