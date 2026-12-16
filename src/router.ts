import { generate } from "./inference/run.js";
import type {
  LLMProvider,
  RouteDecision,
  RouteOutcome,
  SamplingConfig,
  SkillRoutingConfig,
  ToolSpec,
  sportsclawConfig,
} from "./types.js";
import { buildProviderOptions, DEFAULT_TOKEN_BUDGETS } from "./types.js";
import { samplingCallOptions } from "./run-manifest.js";
import type { AgentDef } from "./agents.js";
import { planSkillCaps } from "./routing/complexity.js";
import { TEAM_ALIASES } from "./routing/team-aliases.js";
import { resolveSkillRoutingSettings, routeSkillsWithJev } from "./routing/skill-routing.js";

type ModelType = Parameters<typeof generate>[1]["model"];

interface RouteInput {
  prompt: string;
  installedSkills: string[];
  toolSpecs: ToolSpec[];
  memoryBlock?: string;
  recentContext?: string; // Last few user messages for multi-turn context
  abortSignal?: AbortSignal;
  model: ModelType;
  modelId: string;
  provider: LLMProvider;
  config: Pick<
    Required<sportsclawConfig>,
    "routingMode" | "routingMaxSkills" | "routingAllowSpillover" | "thinkingBudget" | "tokenBudgets"
  > & {
    /** Opt-in decision routing. Omitted keeps the generative router. */
    routing?: SkillRoutingConfig;
    /** Sampling pins for the LLM router call. Omitted sends none. */
    sampling?: SamplingConfig;
  };
}

interface LlmRouteAttempt {
  decision: Partial<RouteDecision> | null;
  durationMs: number;
  succeeded: boolean;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
}

const HELPER_SKILLS = new Set(["news", "kalshi", "polymarket", "betting", "markets"]);
const TOOL_TOKEN_STOP_WORDS = new Set([
  "get",
  "list",
  "fetch",
  "items",
  "item",
  "current",
  "season",
  "team",
  "teams",
  "player",
  "players",
  "info",
  "stats",
  "data",
  "by",
  "for",
  "and",
  "all",
]);

const BASE_SKILL_ALIASES: Record<string, string[]> = {
  football: [
    "soccer",
    "premier league",
    "la liga",
    "serie a",
    "bundesliga",
    "champions league",
    "europa league",
    "mls",
  ],
  f1: ["formula 1", "formula one", "grand prix"],
  cfb: ["college football", "ncaaf"],
  cbb: ["college basketball", "march madness", "ncaab"],
  // Names that belong to one installed skill only. "US Open" is left out:
  // tennis and golf both have one.
  tennis: ["wimbledon", "roland garros", "australian open", "atp", "wta", "men's singles", "women's singles"],
  nhl: ["stanley cup", "ice hockey"],
  nfl: ["super bowl", "afc championship", "nfc championship"],
  cricket: ["ipl", "indian premier league", "big bash", "t20", "odi"],
  golf: ["pga tour", "lpga", "ryder cup"],
  volleyball: ["nevobo"],
  xctf: ["tfrrs"],
  mma: ["ufc", "mixed martial arts", "contender series"],
  metadata: ["thesportsdb"],
};

/** Skills whose name is a word other installed sports also use ("football"). */
const SHARED_WORD_SKILLS: Record<string, string[]> = { football: ["cfb", "nfl"] };

const SKILL_ALIASES: Record<string, string[]> = { ...BASE_SKILL_ALIASES };
for (const [skill, teams] of Object.entries(TEAM_ALIASES)) {
  SKILL_ALIASES[skill] = [...(SKILL_ALIASES[skill] ?? []), ...teams];
}

/** MCP/pod intent patterns — matches queries targeting pod entities, not sports.
 *  Patterns use word boundaries and require MCP-specific entity nouns to avoid
 *  false positives on sport queries like "search documents about basketball". */
const MCP_INTENT_PATTERNS = [
  // Explicit MCP/pod keywords — always match
  /\b(pod|machina|mcp)\b/,
  // CRUD verbs targeting MCP entities — require "my/the/stored/saved" qualifier
  // or a possessive to disambiguate from general queries
  /\b(list|show|get|browse|delete|remove)\b.*\b(my|the|stored|saved|all)\b.*\b(documents?|workflows?|agents?|connectors?|prompts?|templates?)\b/,
  /\b(create|save|store|update)\b\s+(a\s+)?(new\s+)?(document|workflow|agent|connector|prompt|template)\b/,
  // Entity-first patterns: "workflow list", "agent execute"
  /\b(workflow|agent|connector)\b\s+(list|execute|run|delete|update|create|search)\b/,
  // Unambiguous MCP operations
  /\b(install|import)\b.*\btemplate\b/,
  /\b(deep.?research|execute.?workflow|execute.?agent)\b/,
  // "what workflows/agents do I have" style
  /\bwhat\b.*\b(workflows?|agents?|connectors?|capabilities?|installed|available)\b/,
];

function isMcpIntent(normalizedPrompt: string): boolean {
  return MCP_INTENT_PATTERNS.some((p) => p.test(normalizedPrompt));
}

// Editorial language often asks for "stories" rather than literally "news".
// A pod mention scopes the research; it must not hide installed news tools.
function isEditorialResearchIntent(prompt: string): boolean {
  return /\b(storylines?|stories|story leads?|team news|brief me|match brief|notícias|noticias|pautas)\b/i.test(prompt);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function countWordHits(text: string, phrase: string): number {
  const pattern = `\\b${escapeRegex(phrase.toLowerCase())}\\b`;
  const matches = text.match(new RegExp(pattern, "g"));
  return matches ? matches.length : 0;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function extractFanProfileSection(memoryBlock?: string): string {
  if (!memoryBlock) return "";
  const marker = "### Fan Profile (FAN_PROFILE.md)";
  const idx = memoryBlock.indexOf(marker);
  if (idx < 0) return "";
  const tail = memoryBlock.slice(idx + marker.length);
  const nextHeader = tail.search(/\n###\s+/);
  return (nextHeader >= 0 ? tail.slice(0, nextHeader) : tail).toLowerCase();
}

function inferHelperSkills(prompt: string, installed: Set<string>): Set<string> {
  const p = prompt.toLowerCase();
  const out = new Set<string>();
  if (
    installed.has("news") &&
    (/\b(news|headline|headlines|rumor|rumours|report|latest)\b/.test(p) || isEditorialResearchIntent(p))
  ) {
    out.add("news");
  }
  if (
    /\b(odds|moneyline|spread|futures|market|bet|betting|prediction)\b/.test(
      p
    )
  ) {
    if (installed.has("kalshi")) out.add("kalshi");
    if (installed.has("polymarket")) out.add("polymarket");
  }
  if (installed.has("kalshi") && /\bkalshi\b/.test(p)) out.add("kalshi");
  if (installed.has("polymarket") && /\bpolymarket\b/.test(p)) {
    out.add("polymarket");
  }

  // Betting analysis — de-vigging, Kelly criterion, edge detection, arbitrage
  if (
    installed.has("betting") &&
    /\b(devig|de-vig|kelly|edge|arbitrage|parlay|convert odds|vig|line movement)\b/.test(p)
  ) {
    out.add("betting");
  }

  // Markets dashboard — unified odds comparison across sources
  if (installed.has("markets")) {
    if (/\b(markets dashboard|compare odds|evaluate market|unified odds)\b/.test(p)) {
      out.add("markets");
    }
    // Cross-venue scans (markets_scan_ev, markets_scan_arbitrage, markets_smart_money).
    // Not bare "ev" or "edge": both are everyday words.
    if (
      /\b(arbs?|arbitrage|arbitragem|expected value|valor esperado|positive ev|ev bets?|value bets?|smart money|sharp money|whales?|big bets|block trades?)\b|(^|\s)\+ev\b/.test(p)
    ) {
      out.add("markets");
      if (installed.has("kalshi")) out.add("kalshi");
      if (installed.has("polymarket")) out.add("polymarket");
    }
    // Co-activate with prediction market skills when both present
    if (
      (out.has("kalshi") || out.has("polymarket")) &&
      (out.has("kalshi") && out.has("polymarket"))
    ) {
      out.add("markets");
    }
  }

  return out;
}

function buildToolTokensBySkill(
  installedSkills: string[],
  toolSpecs: ToolSpec[]
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const installed = new Set(installedSkills);

  for (const skill of installedSkills) {
    map.set(skill, new Set());
  }

  for (const spec of toolSpecs) {
    const splitIdx = spec.name.indexOf("_");
    if (splitIdx <= 0) continue;
    const skill = spec.name.slice(0, splitIdx);
    if (!installed.has(skill)) continue;
    const suffix = spec.name.slice(splitIdx + 1);
    const parts = suffix
      .split("_")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length >= 3 && !TOOL_TOKEN_STOP_WORDS.has(part));
    const bucket = map.get(skill);
    if (!bucket) continue;
    for (const part of parts) {
      bucket.add(part);
    }
  }

  return map;
}

function parseRouterJson(text: string): Partial<RouteDecision> | null {
  const candidate = text.match(/\{[\s\S]*\}/)?.[0];
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate) as {
      selected_skills?: unknown;
      mode?: unknown;
      confidence?: unknown;
      reason?: unknown;
      intent?: unknown;
      needs_clarification?: unknown;
    };
    const selectedSkills = Array.isArray(parsed.selected_skills)
      ? parsed.selected_skills.filter(
          (value): value is string => typeof value === "string"
        )
      : [];
    const mode =
      parsed.mode === "focused" || parsed.mode === "ambiguous"
        ? parsed.mode
        : undefined;
    const confidence =
      typeof parsed.confidence === "number" ? clamp01(parsed.confidence) : 0;
    const reason = typeof parsed.reason === "string" ? parsed.reason : "";
    const intent = typeof parsed.intent === "string" ? parsed.intent : undefined;
    const needsClarification =
      typeof parsed.needs_clarification === "boolean"
        ? parsed.needs_clarification
        : false;
    return {
      selectedSkills,
      ...(mode ? { mode } : {}),
      confidence,
      reason,
      ...(intent ? { intent } : {}),
      needsClarification,
    };
  } catch {
    return null;
  }
}

async function runLlmRouter(
  input: RouteInput,
  model: ModelType,
  deterministicCandidates: string[],
  memoryRanking: string[]
): Promise<LlmRouteAttempt> {
  const allowedSkills = input.installedSkills.join(", ");
  const candidateHint =
    deterministicCandidates.length > 0
      ? deterministicCandidates.join(", ")
      : "none";
  const memoryHint = memoryRanking.length > 0 ? memoryRanking.join(", ") : "none";
  const startedAt = Date.now();

  try {
    const result = await generate({ purpose: "routing" }, {
      model,
      ...samplingCallOptions(input.config.sampling ?? {}),
      system: [
        "You route sports queries to tool skill domains.",
        "Return STRICT JSON only. No markdown, no prose.",
        "Choose only from allowed skills. Keep selection minimal.",
        "Return an empty selected_skills only when the prompt names a sport no allowed skill covers (e.g. boxing, rugby, esports). When the sport is not named, choose the most likely skill.",
        "If one sport is explicit, mode must be focused.",
        "If prompt is broad/vague, mode may be ambiguous.",
        "Also classify the query intent as one of: live_scores, standings, schedule, odds, best_bets, player_stats, team_stats, news, roster, analysis, prediction, ambiguous.",
        "Set needs_clarification to true ONLY when the user's intent is genuinely unclear even after knowing the sport (e.g. bare sport name with no context). Do NOT set it for any query that is reasonably interpretable.",
      ].join(" "),
      prompt: [
        `Allowed skills: ${allowedSkills}`,
        `Deterministic candidates: ${candidateHint}`,
        `Memory preference ranking: ${memoryHint}`,
        ...(input.recentContext ? [`Recent conversation context: ${input.recentContext}`] : []),
        `User prompt: ${input.prompt}`,
        `Return JSON schema: {"selected_skills":["skill"],"mode":"focused|ambiguous","confidence":0.0,"reason":"short reason","intent":"live_scores|standings|schedule|odds|best_bets|player_stats|team_stats|news|roster|analysis|prediction|ambiguous","needs_clarification":false}`,
      ].join("\n"),
      maxOutputTokens: input.config.tokenBudgets?.router ?? DEFAULT_TOKEN_BUDGETS.router,
      abortSignal: input.abortSignal,
      ...(() => {
        const mainBudget = input.config.thinkingBudget ?? 8192;
        const routerBudget = mainBudget > 0 ? Math.max(256, Math.floor(mainBudget / 16)) : 0;
        const opts = buildProviderOptions(input.provider, routerBudget);
        return opts ? { providerOptions: opts } : {};
      })(),
    });
    const parsed = parseRouterJson(result.text ?? "");
    const u = result.totalUsage ?? result.usage;
    const inputTokens = u?.inputTokens ?? 0;
    const outputTokens = u?.outputTokens ?? 0;
    return {
      decision: parsed,
      durationMs: Date.now() - startedAt,
      succeeded: Boolean(parsed),
      usage: { inputTokens, outputTokens, totalTokens: u?.totalTokens ?? inputTokens + outputTokens },
    };
  } catch {
    return {
      decision: null,
      durationMs: Date.now() - startedAt,
      succeeded: false,
    };
  }
}

export async function routePromptToSkills(input: RouteInput): Promise<RouteOutcome> {
  const isSoftLock = input.config.routingMode === "soft_lock";
  const installedSet = new Set(input.installedSkills);
  if (installedSet.size === 0) {
    return {
      decision: {
        selectedSkills: [],
        mode: "ambiguous",
        confidence: 0,
        reason: "No sport schemas installed.",
      },
      meta: {
        modelUsed: null,
        llmAttempted: false,
        llmSucceeded: false,
        llmDurationMs: 0,
      },
    };
  }

  const promptNorm = normalizeText(input.prompt);

  const capPlan = planSkillCaps(input.prompt, {
    routingMaxSkills: input.config.routingMaxSkills,
    routingAllowSpillover: input.config.routingAllowSpillover,
  });
  const effectiveMaxSkills = Math.max(input.config.routingMaxSkills, capPlan.maxSkills);
  const seededSkills = capPlan.addSkills.filter((s) => input.installedSkills.includes(s));

  // --- MCP intent early exit ---
  // If the prompt targets pod/MCP entities and MCP tools are present in the
  // tool specs, return immediately with high confidence and zero sport skills.
  // This skips the expensive LLM router call for non-sport queries like
  // "list my workflows", "what documents are stored?", or "execute agent X".
  const hasMcpTools = input.toolSpecs.some((s) => s.name.startsWith("mcp__"));
  if (hasMcpTools && isMcpIntent(promptNorm) && !isEditorialResearchIntent(promptNorm)) {
    return {
      decision: {
        selectedSkills: [],
        mode: "focused",
        confidence: 0.95,
        reason: "MCP pod intent detected — routing to MCP tools, skipping sport selection",
      },
      meta: {
        modelUsed: null,
        llmAttempted: false,
        llmSucceeded: false,
        llmDurationMs: 0,
      },
    };
  }

  const helperSkills = new Set([...inferHelperSkills(promptNorm, installedSet), ...seededSkills]);

  // --- Opt-in decision routing -------------------------------------------
  // Jev replaces the generative router call entirely: one decision, no
  // fallback, and no fan-profile affinity feeding the route. Gemini Decisions
  // is a fast first pass instead: unless it selects at least one sport skill,
  // the generative router below decides. A helper-only pick (Polymarket alone
  // for a Stanley Cup market) missed the sport's data. On an 855-prompt routing
  // eval Gemini Decisions alone left 5% of answerable prompts empty; with the
  // fallback, recall was 99.2% at a median under 0.7 s, against 99.4% at 2.3 s
  // for the generative router alone. Off unless configured.
  const routingSettings = resolveSkillRoutingSettings(input.config.routing);
  if (routingSettings.provider !== "generative" || routingSettings.diagnostics.length > 0) {
    const decided = await routeSkillsWithJev(
      {
        prompt: input.prompt,
        installedSkills: input.installedSkills,
        toolSpecs: input.toolSpecs,
        helperSkills: Array.from(helperSkills),
        ...(input.recentContext ? { recentContext: input.recentContext } : {}),
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
      routingSettings
    );
    const pickedSport = decided.decision.selectedSkills.some((skill) => !HELPER_SKILLS.has(skill));
    const geminiFallsThrough =
      routingSettings.provider === "gemini" &&
      (decided.meta.routing?.status !== "selected" || !pickedSport) &&
      !input.abortSignal?.aborted;
    if (!geminiFallsThrough) return decided;
  }

  const fanProfile = extractFanProfileSection(input.memoryBlock);
  const toolTokens = buildToolTokensBySkill(input.installedSkills, input.toolSpecs);

  const skillScore = new Map<string, number>();
  const explicitSkills = new Set<string>();
  const nameOnlySkills = new Set<string>();
  const memoryScore = new Map<string, number>();

  for (const skill of input.installedSkills) {
    if (HELPER_SKILLS.has(skill)) continue;
    let score = 0;

    if (countWordHits(promptNorm, skill) > 0) {
      score += 4;
      explicitSkills.add(skill);
      nameOnlySkills.add(skill);
    }

    for (const alias of SKILL_ALIASES[skill] ?? []) {
      const aliasHits = countWordHits(promptNorm, alias);
      if (aliasHits > 0) {
        score += 3 * aliasHits;
        explicitSkills.add(skill);
        nameOnlySkills.delete(skill);
      }
    }

    for (const token of toolTokens.get(skill) ?? []) {
      if (countWordHits(promptNorm, token) > 0) {
        score += 0.4;
      }
    }

    skillScore.set(skill, score);

    let affinity = countWordHits(fanProfile, skill);
    for (const alias of SKILL_ALIASES[skill] ?? []) {
      affinity += countWordHits(fanProfile, alias);
    }
    memoryScore.set(skill, affinity);
  }

  // A skill named by a shared word is only explicit when no other sport that
  // uses the word is named: "college football" and "NFL football" are not soccer.
  for (const [skill, others] of Object.entries(SHARED_WORD_SKILLS)) {
    if (nameOnlySkills.has(skill) && others.some((other) => explicitSkills.has(other))) {
      explicitSkills.delete(skill);
      skillScore.set(skill, (skillScore.get(skill) ?? 0) - 4);
    }
  }

  const rankedDeterministic = Array.from(skillScore.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([skill]) => skill);

  const rankedMemory = Array.from(memoryScore.entries())
    .filter((entry) => entry[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([skill]) => skill);

  const deterministicCandidates = Array.from(
    new Set([...rankedDeterministic.slice(0, 4), ...seededSkills])
  ).slice(0, effectiveMaxSkills);

  let primaryAttempt = await runLlmRouter(
    input,
    input.model,
    deterministicCandidates,
    rankedMemory.slice(0, 4)
  );
  // A failed route falls back to tool-name word overlap, which favours the
  // skill with the most tools (cbb) over the sport the prompt is about. One
  // retry is cheaper than answering from the wrong sport's tools.
  let llmDurationMs = primaryAttempt.durationMs;
  let retryUsage: LlmRouteAttempt["usage"];
  if (!primaryAttempt.succeeded && explicitSkills.size === 0 && !input.abortSignal?.aborted) {
    retryUsage = primaryAttempt.usage;
    primaryAttempt = await runLlmRouter(input, input.model, deterministicCandidates, rankedMemory.slice(0, 4));
    llmDurationMs += primaryAttempt.durationMs;
  }
  const llmDecision = primaryAttempt.decision;
  const llmSucceeded = primaryAttempt.succeeded;
  const modelUsed: string | null = llmSucceeded ? input.modelId : null;

  const selected = new Set<string>();
  let mode: "focused" | "ambiguous" =
    explicitSkills.size <= 1 ? "focused" : "ambiguous";
  let confidence = explicitSkills.size > 0 ? 0.9 : 0.55;
  let reason =
    explicitSkills.size > 0
      ? `Explicit intent detected for: ${Array.from(explicitSkills).join(", ")}`
      : "No explicit sport detected; using broad routing.";

  let llmIntent: string | undefined;
  let llmNeedsClarification = false;

  if (llmDecision?.selectedSkills && llmDecision.selectedSkills.length > 0) {
    const valid = llmDecision.selectedSkills.filter((skill) =>
      installedSet.has(skill)
    );
    for (const skill of valid) {
      selected.add(skill);
    }
    if (llmDecision.mode) mode = llmDecision.mode;
    if (typeof llmDecision.confidence === "number") {
      confidence = clamp01(llmDecision.confidence);
    }
    if (llmDecision.reason) reason = llmDecision.reason;
    // Propagate intent classification and clarification signal
    if (llmDecision.intent) llmIntent = llmDecision.intent;
    if (llmDecision.needsClarification) llmNeedsClarification = llmDecision.needsClarification;
  }

  let primarySkills: string[] = [];

  if (explicitSkills.size > 0) {
    // If the user explicitly named a sport, keep routing locked to that sport
    // to prevent unrelated tool calls.
    primarySkills = Array.from(explicitSkills);
    const spilloverLimit = 0;
    for (const memorySkill of rankedMemory) {
      if (primarySkills.length >= explicitSkills.size + spilloverLimit) break;
      if (explicitSkills.has(memorySkill)) continue;
      primarySkills.push(memorySkill);
    }
  } else if (selected.size === 0) {
    // Tool-name overlap stands in for a failed router call only. A router that
    // answered "none" is kept: overlap sent UFC questions to soccer's event tools.
    const fallback = llmSucceeded
      ? undefined
      : rankedDeterministic.find((skill) => skillScore.get(skill)! > 0);
    if (fallback) {
      selected.add(fallback);
      mode = "focused";
      confidence = Math.max(confidence, 0.65);
      reason = `Deterministic fallback selected: ${fallback}`;
    } else {
      for (const skill of rankedMemory.slice(0, effectiveMaxSkills)) {
        selected.add(skill);
      }
      if (selected.size > 0) {
        mode = "ambiguous";
        confidence = Math.max(confidence, 0.45);
        reason = "Used fan profile preference ranking for broad prompt.";
      }
    }
    primarySkills = Array.from(selected).filter(
      (skill) => !HELPER_SKILLS.has(skill)
    );
  } else {
    primarySkills = Array.from(selected).filter(
      (skill) => !HELPER_SKILLS.has(skill)
    );
  }
  let routedPrimary: string[] = [];

  if (mode === "focused") {
    const spillover = isSoftLock ? input.config.routingAllowSpillover : 0;
    const limit = Math.max(1, 1 + spillover);
    routedPrimary = primarySkills.slice(0, limit);
  } else {
    const limit = Math.max(1, effectiveMaxSkills);
    routedPrimary = primarySkills.slice(0, limit);
  }

  if (routedPrimary.length === 0 && primarySkills.length > 0) {
    routedPrimary = [primarySkills[0]];
  }

  const finalSkills = new Set<string>();
  for (const skill of routedPrimary) {
    finalSkills.add(skill);
  }
  for (const helper of helperSkills) {
    finalSkills.add(helper);
  }

  return {
    decision: {
      selectedSkills: Array.from(finalSkills),
      mode,
      confidence: clamp01(confidence),
      reason,
      ...(llmIntent ? { intent: llmIntent } : {}),
      needsClarification: llmNeedsClarification,
    },
    meta: {
      modelUsed,
      llmAttempted: true,
      llmSucceeded,
      llmDurationMs,
      ...(() => {
        const a = retryUsage, b = primaryAttempt.usage;
        const usage = a && b
          ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, totalTokens: a.totalTokens + b.totalTokens }
          : a ?? b;
        return usage ? { llmUsage: usage } : {};
      })(),
    },
  };
}

// ---------------------------------------------------------------------------
// Agent routing — pick the best agent for a given prompt + selected skills
// ---------------------------------------------------------------------------

export interface AgentRouteResult {
  agent: AgentDef;
  score: number;
  reason: string;
}

/**
 * Given the skills selected by `routePromptToSkills`, score each agent
 * and return the top matches. Uses a simple overlap-based heuristic:
 *
 *   1. If prompt explicitly mentions an agent name → that agent wins (solo)
 *   2. If `intentTags` are provided, prefer agents that claim a matching tag
 *      in their frontmatter (e.g. visual prompts → an agent tagged `visual`)
 *   3. Otherwise, score = (agent.skills ∩ selectedSkills).size / selectedSkills.size
 *   4. Agents with empty skills[] are generalists (score = 0.3 baseline)
 *   5. Tie-break: agent with broader coverage (more skills) wins
 *
 * `intentTags` lets the engine pre-classify a prompt (e.g. "visual" via
 * `isVisualIntent`) and route it to a purpose-built agent regardless of
 * whether any sport skills matched. Empty array (default) preserves the
 * legacy two-phase behavior.
 *
 * Returns up to `maxAgents` agents with score > 0.5 (at least 1 if any exist).
 * Returns empty array if no agents are available.
 */
export function routeToAgents(
  agents: AgentDef[],
  selectedSkills: string[],
  prompt: string,
  intentTags: string[] = [],
  maxAgents = 2
): AgentRouteResult[] {
  if (agents.length === 0) return [];
  if (agents.length === 1) {
    return [{ agent: agents[0], score: 1, reason: "Only agent available." }];
  }

  const promptLower = prompt.toLowerCase();
  const selectedSet = new Set(selectedSkills);

  // Phase 1: Check for explicit agent name in prompt
  for (const agent of agents) {
    const nameLower = agent.name.toLowerCase();
    const idLower = agent.id.toLowerCase();
    if (
      promptLower.includes(nameLower) ||
      promptLower.includes(idLower) ||
      promptLower.includes(`@${idLower}`)
    ) {
      return [{ agent, score: 1, reason: `Explicit mention: "${agent.name}"` }];
    }
  }

  // Phase 1.5: Intent-tag match — purpose-built agents win on intent hits.
  // Prefer the most narrowly-scoped agent (fewest skills) to surface
  // specialists like a creative-only "visual" agent over a multi-skill
  // generalist that happens to share the tag.
  if (intentTags.length > 0) {
    const tagSet = new Set(intentTags);
    const matched = agents.filter((a) => a.tags.some((t) => tagSet.has(t)));
    if (matched.length > 0) {
      matched.sort((a, b) => a.skills.length - b.skills.length);
      const winner = matched[0];
      const matchedTags = winner.tags.filter((t) => tagSet.has(t));
      return [
        {
          agent: winner,
          score: 1,
          reason: `Intent tag match: ${matchedTags.join(", ")}`,
        },
      ];
    }
  }

  // Phase 2: Score by skill overlap
  const scored: AgentRouteResult[] = [];

  for (const agent of agents) {
    if (agent.skills.length === 0) {
      // Generalist agent — low baseline score
      scored.push({ agent, score: 0.3, reason: "Generalist (no skill filter)." });
      continue;
    }

    const agentSkillSet = new Set(agent.skills);

    if (selectedSet.size === 0) {
      // No skills were selected (e.g. conversational query)
      scored.push({ agent, score: 0.3, reason: "No skills to match." });
      continue;
    }

    // Count overlap
    let overlap = 0;
    for (const skill of selectedSkills) {
      if (agentSkillSet.has(skill)) overlap++;
    }

    // Score = overlap ratio, with bonus for coverage breadth
    const overlapRatio = overlap / selectedSet.size;
    // Coverage bonus: agents with more skills = broader coverage, better generalist
    const coverageBonus = overlap > 0 ? 0.01 * (agent.skills.length / 20) : 0;
    const score = overlapRatio + coverageBonus;

    const reason =
      overlap > 0
        ? `Skill overlap: ${overlap}/${selectedSet.size} (${agent.skills.filter((s) => selectedSet.has(s)).join(", ")})`
        : "No skill overlap.";

    scored.push({ agent, score, reason });
  }

  // Sort: highest score first, then by broader coverage (more skills = better generalist)
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.agent.skills.length - a.agent.skills.length;
  });

  // Return top agents with score > 0.5, capped at maxAgents.
  // Always return at least 1 if any agents exist.
  const strong = scored.filter((r) => r.score > 0.5).slice(0, maxAgents);
  if (strong.length > 0) return strong;
  return scored.length > 0 ? [scored[0]] : [];
}
