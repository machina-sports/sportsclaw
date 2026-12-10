/**
 * Opt-in skill routing over the generic `CapabilityRouter`.
 *
 * This is the only place the engine's skill vocabulary meets the generic
 * routing primitive. It is off by default: with no `routing` config and no
 * `SPORTSCLAW_ROUTING_*` environment variable the generative router in
 * `router.ts` runs exactly as before.
 *
 * When it is on, it *replaces* the generative router call rather than adding a
 * second one, and there is no generative fallback: a withheld data policy, a
 * missing credential, a denied auth, a timeout or a cancellation is reported as
 * `unavailable`, never as a weaker selection. An ambiguous or unsupported
 * request survives to the engine as itself.
 *
 * What is never sent: the memory block, the fan profile, tool arguments,
 * credentials and — unless `includeRecentContext` is explicitly true (or
 * SPORTSCLAW_ROUTING_RECENT_CONTEXT=true) — the recent user messages.
 */

import { CapabilityRouter, ROUTING_LIMITS, type CapabilityCandidate } from "./capability-router.js";
import type {
  ResolvedSkillRoutingSettings,
  RouteOutcome,
  SkillRoutingConfig,
  SkillRoutingMeta,
  ToolSpec,
} from "../types.js";

const DEFAULT_MODEL = "jev-1.13.0";
const DEFAULT_GEMINI_MODEL = "gemini-decision-1";
const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 60_000;
const MODEL_PATTERN = /^jev-\d+\.\d+\.\d+$/;
const GEMINI_MODEL_PATTERN = /^gemini-decision-[a-z0-9][a-z0-9.-]*$/;
/** One exact tool name: no wildcard, blank or whitespace. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Operation names per candidate description, so one skill stays one short line. */
const MAX_OPERATIONS_PER_SKILL = 8;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Explicit configuration always wins over the environment. An out-of-range or
 * unknown value is recorded as a diagnostic and never silently switches the
 * provider: `routeSkillsWithJev` turns any diagnostic into `unavailable`.
 */
export function resolveSkillRoutingSettings(
  config?: SkillRoutingConfig
): ResolvedSkillRoutingSettings {
  const env = config?.env ?? process.env;
  const diagnostics: string[] = [];

  const pick = <T extends string>(
    field: string,
    explicit: string | undefined,
    envValue: string | undefined,
    allowed: readonly T[],
    fallback: T
  ): T => {
    const value = explicit ?? envValue;
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string") {
      diagnostics.push(`invalid_${field}`);
      return fallback;
    }
    const raw = value.trim().toLowerCase();
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    diagnostics.push(`invalid_${field}`);
    return fallback;
  };

  const number = (field: string, value: unknown, min: number, max: number, fallback: number): number => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      diagnostics.push(`invalid_${field}`);
      return fallback;
    }
    return value;
  };

  const provider = pick(
    "provider",
    config?.provider,
    env.SPORTSCLAW_ROUTING_PROVIDER,
    ["generative", "jev", "gemini"] as const,
    "generative"
  );
  const dataPolicy = pick(
    "dataPolicy",
    config?.dataPolicy,
    env.SPORTSCLAW_ROUTING_DATA_POLICY,
    ["local_only", "cloud_allowed"] as const,
    "local_only"
  );

  // Explicit config wins; the environment pins a hosted model without a config rewrite.
  const rawModel: unknown =
    config?.model !== undefined ? config.model : env.SPORTSCLAW_ROUTING_MODEL || undefined;
  const gemini = provider === "gemini";
  let model = gemini ? DEFAULT_GEMINI_MODEL : DEFAULT_MODEL;
  if (rawModel !== undefined) {
    if (typeof rawModel === "string" && (gemini ? GEMINI_MODEL_PATTERN : MODEL_PATTERN).test(rawModel)) model = rawModel;
    else diagnostics.push("invalid_model");
  }

  let maxSelected: number = ROUTING_LIMITS.defaultMaxSelected;
  if (config?.maxSelected !== undefined) {
    const requested = config.maxSelected;
    if (Number.isInteger(requested) && requested >= 1 && requested <= ROUTING_LIMITS.maxCandidates) {
      maxSelected = requested;
    } else {
      diagnostics.push("invalid_maxSelected");
    }
  }

  // Exact tool names only: explicit config wins, a malformed value approves
  // nothing and is reported, never repaired or replaced by the environment.
  const rawPool: unknown =
    config?.publicDataTools !== undefined ? config.publicDataTools : env.SPORTSCLAW_ROUTING_PUBLIC_DATA_TOOLS || undefined;
  let publicDataTools: string[] = [];
  if (rawPool !== undefined) {
    let pool: unknown = rawPool;
    if (config?.publicDataTools === undefined) {
      try {
        pool = JSON.parse(rawPool as string);
      } catch {
        pool = undefined;
      }
    }
    if (Array.isArray(pool) && pool.every((name) => typeof name === "string" && TOOL_NAME_PATTERN.test(name))) {
      publicDataTools = [...new Set(pool as string[])];
    } else {
      diagnostics.push("invalid_publicDataTools");
    }
  }

  return {
    provider,
    dataPolicy,
    model,
    publicDataTools,
    timeoutMs: number("timeoutMs", config?.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    confidenceThreshold: number(
      "confidenceThreshold",
      config?.confidenceThreshold,
      ROUTING_LIMITS.minConfidenceThreshold,
      1,
      ROUTING_LIMITS.defaultConfidenceThreshold
    ),
    marginThreshold: number(
      "marginThreshold",
      config?.marginThreshold,
      0,
      1,
      ROUTING_LIMITS.defaultMarginThreshold
    ),
    maxSelected,
    // A short follow-up ("go get it", "only 5 games?") names no sport: without
    // the last user messages the router advises no data tools at all.
    includeRecentContext:
      config?.includeRecentContext !== undefined
        ? config.includeRecentContext === true
        : (env.SPORTSCLAW_ROUTING_RECENT_CONTEXT ?? "").trim().toLowerCase() === "true",
    transport: config?.transport,
    env: config?.env,
    diagnostics,
  };
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * One candidate per installed skill, described by its own ID and the operation
 * names its tools expose. No argument schema, no credential, no memory and no
 * context document: a description says what a skill can fetch, nothing else.
 */
export function buildSkillCandidates(
  installedSkills: readonly string[],
  toolSpecs: readonly ToolSpec[]
): CapabilityCandidate[] {
  const operations = new Map<string, string[]>();
  for (const skill of installedSkills) operations.set(skill, []);

  for (const spec of toolSpecs) {
    const splitIdx = spec.name.indexOf("_");
    if (splitIdx <= 0) continue;
    const bucket = operations.get(spec.name.slice(0, splitIdx));
    if (!bucket) continue;
    const operation = spec.name.slice(splitIdx + 1).replace(/_/g, " ").trim();
    if (operation.length > 0 && !bucket.includes(operation)) bucket.push(operation);
  }

  return installedSkills.map((skill) => {
    const ops = (operations.get(skill) ?? []).slice(0, MAX_OPERATIONS_PER_SKILL);
    let description = describeSkill(skill, ops);
    // Drop whole operation names rather than cutting one in half.
    while (description.length > ROUTING_LIMITS.maxDescriptionChars && ops.length > 0) {
      ops.pop();
      description = describeSkill(skill, ops);
    }
    return { id: skill, description };
  });
}

/**
 * What each installed skill covers, from its sports-skills SKILL.md. A skill ID
 * alone misleads a decision model: "football" is soccer here, and Gemini
 * Decisions sent NFL questions to it when candidates carried only the ID.
 */
const SKILL_SUBJECTS: Record<string, string> = {
  betting: "betting math (odds conversion, de-vigging, edges, Kelly, parlays) for any sport",
  cbb: "NCAA college basketball",
  cfb: "NCAA college football",
  cricket: "cricket",
  f1: "Formula 1 motor racing",
  football: "soccer (association football): Premier League, La Liga, Bundesliga, Serie A, Ligue 1, MLS, Champions League, World Cup",
  golf: "golf: PGA Tour, LPGA, DP World Tour",
  kalshi: "Kalshi prediction-market prices",
  markets: "prediction-market dashboards and odds comparison across Kalshi and Polymarket",
  metadata: "team logos, player photos, stadium and league info (TheSportsDB)",
  mlb: "MLB baseball",
  nba: "NBA basketball",
  news: "sports news headlines and articles for any sport",
  nfl: "NFL professional American football",
  nhl: "NHL ice hockey",
  polymarket: "Polymarket prediction-market prices",
  tennis: "ATP and WTA tennis",
  volleyball: "Dutch volleyball (Nevobo)",
  wnba: "WNBA basketball",
  xctf: "NCAA cross country and track & field athletes (TFRRS)",
};

function describeSkill(skill: string, operations: readonly string[]): string {
  const subject = SKILL_SUBJECTS[skill] ? `: ${SKILL_SUBJECTS[skill]}` : "";
  return operations.length > 0
    ? `Sports data skill "${skill}"${subject}. Available operations: ${operations.join(", ")}.`
    : `Sports data skill "${skill}"${subject}. No operation names published.`;
}

// ---------------------------------------------------------------------------
// Deterministic fast path
// ---------------------------------------------------------------------------

/** Exact, unambiguous aliases only. A partial or fuzzy hit is not a match. */
const SPORT_ALIASES: Record<string, string> = {
  soccer: "football",
  "formula 1": "f1",
  "formula one": "f1",
  "college football": "cfb",
  ncaaf: "cfb",
  "college basketball": "cbb",
  ncaab: "cbb",
};

const INTENT_WORDS = new Set(["score", "scores", "standings", "schedule", "schedules"]);
const TIME_WORDS = new Set(["today", "tonight"]);

/**
 * Matches only a *whole* request of the shape `<sport>[ and <sport>…] <intent>
 * [today|tonight]`, e.g. "NBA scores", "NFL standings tonight", "NBA and NFL
 * scores". Anything else — an extra clause, another intent, an unsupported
 * word, a date this cannot pin down — returns undefined so the model decides.
 *
 * A named sport somewhere in a longer sentence is deliberately NOT a match:
 * recognising one token is not understanding the request.
 */
export function deterministicSkillMatch(
  prompt: string,
  installedSkills: readonly string[]
): string[] | undefined {
  return parseDeterministicLookup(prompt, installedSkills)?.skills;
}

/** The same whole-request grammar as deterministicSkillMatch, with its parsed intent. */
export function parseDeterministicLookup(
  prompt: string,
  installedSkills: readonly string[]
): { skills: string[]; intent: string; timeWord?: string } | undefined {
  const installed = new Set(installedSkills);
  const normalized = prompt.toLowerCase().replace(/[?.!]+$/, "").replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;

  const words = normalized.split(" ");
  const timeWord = TIME_WORDS.has(words[words.length - 1]) ? words.pop() : undefined;
  const intent = words.pop();
  if (intent === undefined || !INTENT_WORDS.has(intent) || words.length === 0) return undefined;

  const selected: string[] = [];
  for (const part of words.join(" ").split(/\s*,\s*|\s+and\s+|\s*&\s*|\s*\/\s*/)) {
    const term = part.trim();
    if (term.length === 0) return undefined;
    const skill = installed.has(term) ? term : SPORT_ALIASES[term];
    if (skill === undefined || !installed.has(skill)) return undefined;
    if (!selected.includes(skill)) selected.push(skill);
  }
  return selected.length > 0 ? { skills: selected, intent, timeWord } : undefined;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export interface JevSkillRouteInput {
  prompt: string;
  installedSkills: string[];
  toolSpecs: ToolSpec[];
  /** Deterministically inferred helper skills (news, markets, …). Ignored: the shortlist is Jev's advice only. */
  helperSkills: readonly string[];
  /** Only forwarded when the caller opted into `includeRecentContext`. */
  recentContext?: string;
  abortSignal?: AbortSignal;
}

/**
 * One bounded routing decision. Never throws: every refusal and failure becomes
 * a typed `RouteMeta.routing` outcome, and only `selected` carries skills.
 */
export async function routeSkillsWithJev(
  input: JevSkillRouteInput,
  settings: ResolvedSkillRoutingSettings
): Promise<RouteOutcome> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const decisionSource = settings.provider === "gemini" ? "gemini" : "jev";

  if (settings.diagnostics.length > 0) {
    // A misconfigured decision router is reported, not quietly replaced by the
    // generative one the caller opted out of.
    return refusal({ status: "unavailable", source: decisionSource, reasonCode: settings.diagnostics[0], latencyMs: elapsed() });
  }

  const deterministic = deterministicSkillMatch(input.prompt, input.installedSkills);
  if (deterministic && deterministic.length > settings.maxSelected) {
    // The request is understood and needs more skills than the cap allows;
    // dropping one would silently answer a narrower question.
    return refusal({
      status: "clarify",
      source: "deterministic",
      reasonCode: "too_many_required",
      latencyMs: elapsed(),
    });
  }

  let router: CapabilityRouter;
  try {
    router = new CapabilityRouter({
      provider: decisionSource,
      dataPolicy: settings.dataPolicy,
      model: settings.model,
      timeoutMs: settings.timeoutMs,
      confidenceThreshold: settings.confidenceThreshold,
      marginThreshold: settings.marginThreshold,
      maxSelected: settings.maxSelected,
      // Skills supply sports data: judge only the external inputs the request
      // needs, not whether the whole reply (writing, explaining, editing) is.
      scope: "external_inputs",
      ...(settings.transport ? { transport: settings.transport } : {}),
      ...(settings.env ? { env: settings.env } : {}),
    });
  } catch {
    return refusal({ status: "unavailable", source: decisionSource, reasonCode: "invalid_config", latencyMs: elapsed() });
  }

  const outcome = await router.route(
    {
      prompt: input.prompt,
      candidates: buildSkillCandidates(input.installedSkills, input.toolSpecs),
      ...(settings.includeRecentContext && input.recentContext ? { recentContext: input.recentContext } : {}),
      ...(deterministic ? { deterministicSelectedIds: deterministic } : {}),
    },
    { ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}) }
  );

  const meta: SkillRoutingMeta = {
    status: outcome.status,
    source: outcome.source,
    reasonCode: outcome.reasonCode,
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(outcome.confidence === undefined ? {} : { confidence: outcome.confidence }),
    ...(outcome.margin === undefined ? {} : { margin: outcome.margin }),
    latencyMs: elapsed(),
  };

  if (outcome.status === "no_tools") {
    // An answer that needs no capability: no skills and no helper union. It
    // grants nothing; the engine decides what may run.
    return {
      decision: {
        selectedSkills: [],
        mode: "focused",
        confidence: outcome.confidence ?? 0,
        reason: `${routingLabel(settings)} routing: ${outcome.reasonCode}`,
        needsClarification: false,
      },
      meta: legacyMeta(meta),
    };
  }
  if (outcome.status !== "selected") return refusal(meta);

  // Every validated ID survives — the selection is not squeezed into the
  // legacy focused slice — and nothing is added to it: the router already
  // capped it, and inferred helper skills are not part of the advice.
  const selectedSkills = [...outcome.selectedIds];

  return {
    decision: {
      selectedSkills,
      mode: outcome.selectedIds.length > 1 ? "ambiguous" : "focused",
      // Legacy confidence for the existing gates. The model's own number, when
      // there is one; a rule decision reports no model confidence in `routing`.
      confidence: outcome.confidence ?? 0.95,
      reason: `${routingLabel(settings)} routing: ${outcome.reasonCode}`,
      needsClarification: false,
    },
    meta: legacyMeta(meta),
  };
}

/** Reason prefix naming the decision provider the operator configured. */
function routingLabel(settings: ResolvedSkillRoutingSettings): string {
  return settings.provider === "gemini" ? "Gemini" : "Jev";
}

function refusal(routing: SkillRoutingMeta): RouteOutcome {
  return {
    decision: {
      selectedSkills: [],
      mode: "ambiguous",
      confidence: 0,
      reason: `${routing.source === "gemini" ? "Gemini" : "Jev"} routing ${routing.status}: ${routing.reasonCode}`,
      needsClarification: routing.status === "clarify",
    },
    meta: legacyMeta(routing),
  };
}

/**
 * The generative telemetry fields stay literally true: no generative router was
 * attempted, so `llmAttempted` is false and the decision detail lives in
 * `routing` instead of being disguised as a main-model call.
 */
function legacyMeta(routing: SkillRoutingMeta) {
  return {
    modelUsed: null,
    llmAttempted: false,
    llmSucceeded: false,
    llmDurationMs: 0,
    routing,
  };
}
