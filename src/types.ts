/**
 * sportsclaw Engine — Type Definitions
 *
 * Shared types for the agent execution loop, tool bridge, and configuration.
 */

import type { ModelMessage } from "ai";
import type { SlipTurnInput, SlipTurnResult } from "./slip-output.js";
import type { ArtifactTurnInput, ArtifactTurnResult } from "./artifact-output.js";
import type { MarketTurnInput, MarketTurnResult } from "./market-cards.js";
import type { StatTurnInput, StatTurnResult } from "./stat-cards.js";
import type { RunTrace } from "./run-manifest.js";

// ---------------------------------------------------------------------------
// Supported LLM providers
// ---------------------------------------------------------------------------

export type LLMProvider = "anthropic" | "openai" | "google" | "azure-foundry" | "openai-compatible" | "gateway";

// ---------------------------------------------------------------------------
// Azure Foundry (Microsoft Foundry / Azure OpenAI) — provider modes
// ---------------------------------------------------------------------------

/**
 * Which wire protocol the Foundry deployment speaks.
 *   - `auto`             — infer from the base URL + model id (default)
 *   - `chat_completions` — OpenAI `/chat/completions`
 *   - `responses`        — OpenAI `/responses`
 *   - `codex_responses`  — OpenAI `/responses` for codex-family deployments
 *   - `anthropic_messages` — Anthropic `/v1/messages` (Azure "services.ai" host)
 */
export type AzureFoundryApiMode =
  | "auto"
  | "chat_completions"
  | "responses"
  | "codex_responses"
  | "anthropic_messages";

/** How to authenticate against Foundry. `api_key` (default) or Entra ID. */
export type AzureFoundryAuthMode = "api_key" | "entra_id";

/**
 * Model families that must use the OpenAI Responses API on Azure Foundry —
 * they reject function tools + reasoning_effort on `/chat/completions`.
 * Mirrors the reasoning-model detection used for a custom `OPENAI_BASE_URL`.
 */
export const AZURE_FOUNDRY_REASONING_FAMILY = /^(gpt-5|o1|o3|o4|codex)/i;

/**
 * Decide whether a Foundry deployment is OpenAI-style or Anthropic-style.
 * Pure: `api_mode` wins when explicit; otherwise infer from the base URL
 * (Azure serves Anthropic models under a `/anthropic` path on the
 * `services.ai.azure.com` host).
 */
export function azureFoundryApiStyle(opts: {
  baseUrl?: string;
  apiMode?: AzureFoundryApiMode;
}): "openai" | "anthropic" {
  const mode = opts.apiMode ?? "auto";
  if (mode === "anthropic_messages") return "anthropic";
  if (mode === "chat_completions" || mode === "responses" || mode === "codex_responses") {
    return "openai";
  }
  // auto — infer from the endpoint shape.
  const url = (opts.baseUrl ?? "").toLowerCase();
  if (url.includes("/anthropic")) return "anthropic";
  return "openai";
}

/**
 * For an OpenAI-style Foundry deployment, pick `responses` vs `chat`.
 * Pure: `api_mode` wins when explicit; otherwise reasoning families use the
 * Responses API and everything else uses Chat Completions.
 */
export function azureFoundryOpenAISubmode(opts: {
  modelId: string;
  apiMode?: AzureFoundryApiMode;
}): "responses" | "chat" {
  const mode = opts.apiMode ?? "auto";
  if (mode === "responses" || mode === "codex_responses") return "responses";
  if (mode === "chat_completions") return "chat";
  return AZURE_FOUNDRY_REASONING_FAMILY.test(opts.modelId) ? "responses" : "chat";
}

// ---------------------------------------------------------------------------
// OpenShell 0.1.x — optional opt-in native inference inside an OpenShell
// sandbox. Absent / disabled block = default direct LLM calls, unchanged.
// See openshell/README.md and docs/openshell-integration-plan.md.
// ---------------------------------------------------------------------------

export type NativeApiMode = "chat" | "responses";

export const DEFAULT_NATIVE_TIMEOUT_MS = 300_000;

/**
 * Explicit native client settings for `resolveModel`. Carries no runtime
 * requirement by itself — `resolveOpenShellEndpoint` adds the OpenShell
 * sandbox guard and credential lookup; NIM roles build one directly.
 */
export interface NativeEndpoint {
  /** Provider-native API base URL (e.g. `https://integrate.api.nvidia.com/v1`). */
  baseUrl: string;
  /** Credential (or OpenShell credential placeholder) sent with every request. */
  apiKey: string;
  /** OpenAI-style request shape. Default `"chat"`. Ignored for Anthropic. */
  apiMode?: NativeApiMode;
  /** Per-request timeout. Unset = the ambient fetch has no extra timeout. */
  timeoutMs?: number;
  /** Who makes the call (e.g. `Role "brain"`), named in a timeout error. */
  timeoutLabel?: string;
  /** Extra fields added to each chat request body: server options such as vLLM's `top_k` or `chat_template_kwargs`. */
  requestBody?: Record<string, unknown>;
  /**
   * Use SportsClaw's private HTTP pool instead of the ambient global fetch
   * dispatcher. Set by `resolveOpenShellEndpoint`; bare endpoints (NIM roles)
   * keep the ambient transport, including any process-wide proxy agent.
   */
  isolated?: boolean;
}

export interface OpenShellConfig {
  /** Default: `true` when the openshell block is present. */
  enabled?: boolean;
  /**
   * Provider-native API base URL the job calls from inside the sandbox
   * (required when enabled). Must be covered by an attached provider
   * profile's endpoints. No credentials, query or fragment.
   */
  baseUrl?: string;
  /**
   * Name of the credential env var the attached provider profile injects
   * (e.g. `NVIDIA_API_KEY`). Its value — an OpenShell placeholder — is sent
   * as the API key. Required unless `credentialless`.
   */
  credentialEnv?: string;
  /** Explicit unauthenticated local endpoint (e.g. a local NIM). */
  credentialless?: boolean;
  /** OpenAI-style request shape. Default `"chat"`. Not valid for Anthropic. */
  apiMode?: NativeApiMode;
  /** Native request timeout. Default 300000. */
  timeoutMs?: number;
}

/**
 * Snapshot of the inference routing decision, attached to every TickEvent
 * so sinks can render or forward it. Optional + additive — sinks that
 * don't know about this field ignore it.
 */
export interface InferenceRoute {
  via: "direct" | "openshell";
  /** Set when `via === "openshell"`. */
  baseUrl?: string;
  provider: LLMProvider;
  model: string;
}

export interface ProviderModelOption {
  value: string;
  label: string;
  hint?: string;
}

export interface ProviderModelProfile {
  defaultModel: string;
  selectableModels: ProviderModelOption[];
}

/** Sentinel value used by the interactive config wizard to collect a free-form model ID. */
export const CUSTOM_MODEL_VALUE = "__custom_model__";

export const PROVIDER_MODEL_PROFILES: Record<LLMProvider, ProviderModelProfile> = {
  anthropic: {
    defaultModel: "claude-opus-4-6",
    selectableModels: [
      {
        value: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        hint: "recommended",
      },
      {
        value: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        hint: "faster, cheaper",
      },
      {
        value: "claude-sonnet-4-5-20250514",
        label: "Claude Sonnet 4.5",
        hint: "legacy stable",
      },
    ],
  },
  openai: {
    defaultModel: "gpt-5.4-mini",
    selectableModels: [
      {
        value: "gpt-5.4-mini",
        label: "GPT-5.4 Mini",
        hint: "recommended",
      },
      {
        value: "gpt-5.4",
        label: "GPT-5.4",
        hint: "most capable",
      },
      {
        value: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        hint: "coding",
      },
      {
        value: "gpt-4o",
        label: "GPT-4o",
        hint: "legacy multimodal",
      },
    ],
  },
  google: {
    defaultModel: "gemini-3.5-flash",
    selectableModels: [
      {
        value: "gemini-3.5-flash",
        label: "Gemini 3.5 Flash",
        hint: "recommended",
      },
      {
        value: "gemini-3.7-flash",
        label: "Gemini 3.7 Flash",
        hint: "latest",
      },
      {
        value: "gemini-3-flash-preview",
        label: "Gemini 3 Flash",
        hint: "preview",
      },
      {
        value: "gemini-3-pro-preview",
        label: "Gemini 3 Pro",
        hint: "preview reasoning",
      },
      {
        value: "gemini-3.1-pro-preview",
        label: "Gemini 3.1 Pro",
        hint: "legacy preview",
      },
    ],
  },
  "azure-foundry": {
    // Azure deployment names are user-defined; these are common defaults. The
    // config wizard also lets you type your own deployment name.
    defaultModel: "gpt-5.2",
    selectableModels: [
      {
        value: "gpt-5.2",
        label: "GPT-5.2 (Azure OpenAI)",
        hint: "responses API",
      },
      {
        value: "gpt-5.4-mini",
        label: "GPT-5.4 Mini (Azure OpenAI)",
        hint: "if deployed",
      },
      {
        value: "gpt-5.4",
        label: "GPT-5.4 (Azure OpenAI)",
        hint: "if deployed",
      },
      {
        value: "gpt-4o",
        label: "GPT-4o (Azure OpenAI)",
        hint: "chat completions",
      },
      {
        value: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6 (Azure)",
        hint: "anthropic messages",
      },
    ],
  },
  "openai-compatible": {
    // Any OpenAI Chat Completions server (NIM, vLLM, Ollama, Groq, ...). Model
    // ids are server-defined, so there is no default: SPORTSCLAW_MODEL must be
    // set. See `openai-compatible.ts`.
    defaultModel: "",
    selectableModels: [],
  },
  gateway: {
    // Vercel AI Gateway: every model as "creator/model", one key
    // (AI_GATEWAY_API_KEY). Fallbacks: SPORTSCLAW_GATEWAY_FALLBACK_MODELS.
    defaultModel: "deepseek/deepseek-v4.1-flash-1017",
    selectableModels: [
      {
        value: "deepseek/deepseek-v4.1-flash-1017",
        label: "DeepSeek V4.1 Flash",
        hint: "recommended: open weights, fast, cheapest",
      },
      {
        value: "openai/gpt-oss-120b",
        label: "gpt-oss-120b",
        hint: "open weights, very fast on Cerebras/Groq",
      },
      {
        value: "zai/glm-5.3",
        label: "GLM-5.3",
        hint: "open weights, strong tool use",
      },
      {
        value: "moonshotai/kimi-k3.1-pro",
        label: "Kimi K3.1 Pro",
        hint: "open weights, deepest reasoning, slow",
      },
      {
        value: "anthropic/claude-haiku-5.5",
        label: "Claude Haiku 5.5",
        hint: "closed, fast",
      },
      {
        value: "google/gemini-3.5-flash",
        label: "Gemini 3.5 Flash",
        hint: "closed, fast",
      },
    ],
  },
};

export const DEFAULT_MODELS: Record<LLMProvider, string> = {
  anthropic: PROVIDER_MODEL_PROFILES.anthropic.defaultModel,
  openai: PROVIDER_MODEL_PROFILES.openai.defaultModel,
  google: PROVIDER_MODEL_PROFILES.google.defaultModel,
  "azure-foundry": PROVIDER_MODEL_PROFILES["azure-foundry"].defaultModel,
  "openai-compatible": PROVIDER_MODEL_PROFILES["openai-compatible"].defaultModel,
  gateway: PROVIDER_MODEL_PROFILES.gateway.defaultModel,
};

// ---------------------------------------------------------------------------
// Per-task-type token budgets
// ---------------------------------------------------------------------------

export interface TokenBudgets {
  main: number;          // Main agentic loop (default: 16384)
  synthesis: number;     // synthesizeFromToolOutputs (default: 2048)
  evidenceGate: number;  // applyEvidenceGate (default: 4096)
  router: number;        // runLlmRouter (default: 1024; thinking tokens count against it)
}

export const DEFAULT_TOKEN_BUDGETS: TokenBudgets = {
  main: 16_384,
  synthesis: 2_048,
  evidenceGate: 4_096,
  router: 1_024,
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------


/** sportsclawConfig.groundingCheck modes. */
export const GROUNDING_CHECKS = ["off", "flag", "correct", "withhold"] as const;
export type GroundingCheck = (typeof GROUNDING_CHECKS)[number];

export interface sportsclawConfig {
  /** LLM provider to use (default: anthropic) */
  provider?: LLMProvider;
  /** Model ID for the chosen provider (default: depends on provider) */
  model?: string;
  /** Maximum agentic turns before the loop halts (default: 25) */
  maxTurns?: number;
  /** Maximum tokens for model responses (default: 4096) */
  maxTokens?: number;
  /** System prompt prepended to every conversation */
  systemPrompt?: string;
  /**
   * IANA time zone for the local date and time the model is told
   * (default: America/Los_Angeles). Use the league's zone, e.g. America/New_York
   * for NBA schedules, so "today" matches the slate. RunOptions.timeZone overrides it.
   */
  timeZone?: string;
  /** Path to the Python interpreter (default: python3) */
  pythonPath?: string;
  /** Timeout in ms for Python subprocess calls (default: 60000) */
  timeout?: number;
  /** Extra environment variables passed to child processes */
  env?: Record<string, string>;
  /** Enable verbose logging (default: false) */
  verbose?: boolean;
  /** Tool routing mode (default: soft_lock) */
  routingMode?: "soft_lock";
  /** Max sport skills to activate for ambiguous prompts (default: 2) */
  routingMaxSkills?: number;
  /** Additional spillover skills allowed in focused routing (default: 1) */
  routingAllowSpillover?: number;
  /** Enable TTL-based tool result caching (default: true) */
  cacheEnabled?: boolean;
  /** Cache time-to-live in milliseconds (default: 300000 = 5 minutes) */
  cacheTtlMs?: number;
  /** Ask for clarification when confidence is low (default: true) */
  clarifyOnLowConfidence?: boolean;
  /** Confidence threshold for clarification (default: 0.5) */
  clarifyThreshold?: number;
  /** Skip fan profile updates and related instructions (e.g. button follow-ups) */
  skipFanProfile?: boolean;
  /** Allow trading tools (Polymarket orders, balance, etc.). Only enable for CLI. Default: false */
  allowTrading?: boolean;
  /** Thinking/reasoning budget in tokens. 0 = disabled. Default: 8192. */
  thinkingBudget?: number;
  /** Per-task-type token budgets. Partial overrides merged with defaults. */
  tokenBudgets?: Partial<TokenBudgets>;
  /** Run multiple routed agents in parallel with synthesis. Default: false */
  parallelAgents?: boolean;
  /**
   * YOLO mode — bypass all interactive approval gates and clarification
   * prompts without halting.  Dangerous tools (write_file, execute_command)
   * execute immediately; ask_user_question auto-selects the first option.
   * When a dangerous tool is called *without* yolo mode, the engine returns
   * a hard error to the LLM instead of blocking on stdin.
   *
   * Designed for headless / CI / autonomous execution.  Default: false.
   */
  yoloMode?: boolean;
  /**
   * Maximum number of messages to keep in the conversation history before
   * automatic context pruning kicks in.  When the message array exceeds
   * this limit, older messages are dropped to stay within budget.
   * Set to 0 to disable automatic pruning.  Default: 80.
   */
  contextPruneThreshold?: number;
  /**
   * Daily LLM token budget (input + output, UTC day). When today's recorded
   * usage reaches this value, run() throws before making any LLM call.
   * 0 disables the gate. Default: 0.
   */
  dailyTokenBudget?: number;
  /**
   * Opt-in evidence verifier settings. Omitted (the default) keeps the
   * existing generative verification path. See `evidence-verifier.ts`.
   */
  evidenceVerifier?: EvidenceVerifierConfig;
  /**
   * Opt-in skill routing settings. Omitted (the default) keeps the existing
   * generative router untouched. See `routing/skill-routing.ts`.
   */
  routing?: SkillRoutingConfig;
  /**
   * Opt-in sampling pins applied to every generation call the engine makes.
   * Omitted fields are not sent, so provider defaults stay unchanged. See
   * `run-manifest.ts`.
   */
  sampling?: SamplingConfig;
  /**
   * Restrict the tools offered to the model to exactly these names. `null`
   * (the default) applies no restriction. Unknown names are ignored here;
   * callers that need a fixed surface should validate with
   * `engine.listToolNames()` first (the bench runner does).
   */
  toolAllowlist?: string[] | null;
  /**
   * Tools defined in the host application's own code, keyed by tool name
   * (lowercase letters, digits and underscores). A name may not reuse a
   * built-in or sport tool. They are offered every turn and follow toolAllowlist.
   */
  hostTools?: Record<string, HostToolDef>;
  /**
   * Deterministic number grounding after the evidence checks: every number of
   * two or more digits in the answer must appear in this turn's tool results,
   * host context, question, caller history or local date, and a scoreline's two
   * numbers must stand together in one source.
   * "flag" records misses in lastRunTrace.numberGrounding; "correct" also asks the
   * main model for one rewrite against the data, told which values no source holds
   * (a model call only when something is missing); "withhold" replaces the answer
   * with the "could not verify" reply. Default "off"; where the config leaves it
   * "off", SPORTSCLAW_GROUNDING_CHECK (same values) sets it.
   */
  groundingCheck?: GroundingCheck;
  /**
   * Who writes the answer when every tool result of the turn is one a fixed
   * renderer fully validates (so far `<league>_get_scoreboard` and
   * `<league>_get_standings`). "model+data": the model's answer, with the data
   * written by code under it; if the answer has a number of two or more digits
   * that none of the turn's sources contains, the data alone is the answer.
   * "data": the data alone, always. What code wrote, and any draft it replaced,
   * are in lastRunTrace.dataAnswer. Otherwise, and with "model" (the default),
   * the model's answer stands.
   */
  answerFrom?: "model" | "model+data" | "data";
  /**
   * Model roles for this engine. When `inference.roles.brain` is set, it is the
   * chat model: its route (a server you run, or a hosted service with a key)
   * replaces `provider` and `model` for every model call the engine makes.
   * Other roles are for `invokeModelRole` and are not used by a chat run.
   */
  inference?: import("./inference/model-role-router.js").ModelRoleRouterConfig;
  /**
   * Opt-in task brief: resolve one bounded intent brief before primary
   * generation (see `task-brief.ts`). It may only narrow already-offered
   * tools and never authorizes a write. Default: false.
   */
  taskBrief?: boolean;
  /**
   * Media stories (operator config). When set, a run offers the media story tools
   * (media_*, story_*, speech_synthesize; see docs/advanced/media-stories.md). Unset
   * (the default, null) offers none of them.
   */
  media?: import("./media/types.js").MediaConfig | null;
}

/**
 * Sampling pins for reproducible runs. Providers may ignore a setting (for
 * example Anthropic has no seed, and ignores temperature while extended
 * thinking is on); the run manifest records any such provider warning.
 */
export interface SamplingConfig {
  /** Sampling temperature, 0–2. */
  temperature?: number;
  /** Integer seed, 0–2147483647, for providers that support one. */
  seed?: number;
}

// ---------------------------------------------------------------------------
// Skill routing (decision provider — see src/routing/skill-routing.ts)
// ---------------------------------------------------------------------------

/** Routing providers are separate from LLMProvider: they never answer a user. */
export type SkillRoutingProvider = "generative" | "jev" | "gemini";

/** Trusted, caller-authored routing settings. Never model-authored. */
export interface SkillRoutingConfig {
  /** Which router to use. Default: "generative" (unchanged behavior). */
  provider?: SkillRoutingProvider;
  /** Cloud consent. "jev" and "gemini" require an explicit "cloud_allowed". Default: "local_only". */
  dataPolicy?: "local_only" | "cloud_allowed";
  /** Pinned decision model. Default: "jev-1.13.0", or "gemini-decision-1" for "gemini". */
  model?: string;
  /** Bounded per-request deadline in ms (250–60000). Default: 8000. */
  timeoutMs?: number;
  /** Minimum answer confidence to act on a decision (0.5–1). Default: 0.9. */
  confidenceThreshold?: number;
  /** Minimum gap between the top two option probabilities (0–1). Default: 0.15. */
  marginThreshold?: number;
  /** Maximum skills one decision may select (1–30). Default: 3. */
  maxSelected?: number;
  /** Send the recent user messages to the decision provider. Default: false (SPORTSCLAW_ROUTING_RECENT_CONTEXT=true). */
  includeRecentContext?: boolean;
  /**
   * Exact installed skill tool names the operator approved as public data reads
   * on every advisory turn, beside Jev's advice. Wins over
   * SPORTSCLAW_ROUTING_PUBLIC_DATA_TOOLS (a JSON array). Default: none. A
   * non-empty pool also makes source-free prose go through the evidence check.
   * Invalid values refuse.
   */
  publicDataTools?: string[];
  /** HTTP seam for embedders and offline tests. Defaults to global fetch. */
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  /** Environment source for opt-in and credential lookup. Defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/** Validated settings produced by resolveSkillRoutingSettings(). */
export interface ResolvedSkillRoutingSettings {
  provider: SkillRoutingProvider;
  dataPolicy: "local_only" | "cloud_allowed";
  model: string;
  timeoutMs: number;
  confidenceThreshold: number;
  marginThreshold: number;
  maxSelected: number;
  includeRecentContext: boolean;
  /** Approved public data tool names; empty when none (or the setting was invalid). */
  publicDataTools: string[];
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  env?: Record<string, string | undefined>;
  /** Sanitized codes for rejected settings, e.g. "invalid_timeoutMs". */
  diagnostics: string[];
}

/** Outcome of an opt-in routing decision. Mirrors the generic router. */
export type SkillRoutingStatus = "selected" | "no_tools" | "clarify" | "unsupported" | "unavailable";

/**
 * Typed routing telemetry. Kept beside the legacy RouteMeta fields rather than
 * folded into them: a Jev decision is never reported as a generative attempt.
 */
export interface SkillRoutingMeta {
  status: SkillRoutingStatus;
  /** Which layer produced the outcome. */
  source: "deterministic" | "jev" | "gemini";
  /** Enumerated code — never provider text. */
  reasonCode: string;
  /** Model reported by a validated response. Absent for a rule decision. */
  model?: string;
  /** Present only when a model answered: never fabricated for a rule decision. */
  confidence?: number;
  margin?: number;
  latencyMs: number;
}

// ---------------------------------------------------------------------------
// Evidence verification (decision provider — see src/evidence-verifier.ts)
// ---------------------------------------------------------------------------

/** Decision providers are separate from LLMProvider: they never answer a user. */
export type EvidenceVerifierProvider = "generative" | "jev" | "gemini";

/** Opt-in settings for the evidence verifier. Every field has a safe default. */
export interface EvidenceVerifierConfig {
  /** Which verifier to use. Default: "generative" (unchanged behavior). */
  provider?: EvidenceVerifierProvider;
  /** Cloud consent. "jev" requires an explicit "cloud_allowed". Default: "local_only". */
  dataPolicy?: "local_only" | "cloud_allowed";
  /** Pinned decision model. Default: "jev-1.13.0". */
  model?: string;
  /** Bounded per-request deadline in ms (250–60000). Default: 8000. */
  timeoutMs?: number;
  /** Minimum per-criterion confidence to act on a decision (0.5–1). Default: 0.9. */
  confidenceThreshold?: number;
  /** Use the generative verifier when a decision is ambiguous. Default: false. */
  fallbackToGenerative?: boolean;
  /**
   * Deployment-owned action when the generative checker flags a draft.
   * "retain" (default) keeps the draft and traces the flags; "correct" opts in
   * to one correction plus the bounded recheck. "flag" keeps the draft and
   * traces the flags for every checker, a decision verifier included, so no
   * flagged answer is rewritten. Invalid values refuse.
   */
  generativeAction?: EvidenceGenerativeAction;
  /**
   * Exact tool IDs whose outputs (and failures) the operator verified as public
   * and may reach the Jev verifier. Wins over SPORTSCLAW_EVIDENCE_PUBLIC_TOOLS
   * (a JSON array). Default: none, so any tool evidence refuses Jev
   * verification. Invalid values refuse.
   */
  publicToolNames?: string[];
  /** HTTP seam for embedders and offline tests. Defaults to global fetch. */
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  /** Environment source for opt-in and credential lookup. Defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export type EvidenceGenerativeAction = "retain" | "correct" | "flag";

/** Validated settings produced by resolveEvidenceVerifierSettings(). */
export interface ResolvedEvidenceVerifierSettings {
  provider: EvidenceVerifierProvider;
  dataPolicy: "local_only" | "cloud_allowed";
  model: string;
  timeoutMs: number;
  confidenceThreshold: number;
  fallbackToGenerative: boolean;
  generativeAction: EvidenceGenerativeAction;
  /** Approved public tool IDs; empty when none (or the setting was invalid). */
  publicToolNames: string[];
  /** True only when the Jev verifier may run. Never carries the credential. */
  enabled: boolean;
  /** Why a requested verifier is not enabled, e.g. "local_only". */
  reasonCode?: string;
  /** Sanitized codes for rejected settings, e.g. "invalid_timeoutMs". */
  diagnostics: string[];
}

/** Fixed criteria judged by the decision verifier (see evidence-verifier.ts). */
export type EvidenceCriterionKey =
  | "factual_support"
  | "qualitative_premises"
  | "coverage_freshness"
  | "caller_constraints";

/** The only accepted choice labels. */
export type EvidenceChoiceLabel = "supported" | "contradicted" | "unknown";

/**
 * One validated per-criterion decision. Fixed criterion and option values only:
 * no source, draft or provider text.
 */
export interface EvidenceVerificationCheck {
  criterion: EvidenceCriterionKey;
  choice: EvidenceChoiceLabel;
  /** Distribution-derived confidence in [0,1]; not the winning probability. */
  confidence: number;
  probabilities: Record<EvidenceChoiceLabel, number>;
}

/** Sanitized measurement record. Never reaches the user-facing answer. */
export interface EvidenceVerificationReceipt {
  provider: EvidenceVerifierProvider;
  /** Model asked for, recorded even when the request never left the process. */
  requestedModel?: string;
  /** Model reported by a validated response that matched the request. */
  model?: string;
  status: "supported" | "contradicted" | "inconclusive" | "unavailable" | "blocked";
  /** Enumerated code — never a provider message or draft text. */
  reasonCode: string;
  latencyMs: number;
  questionCount: number;
  usage?: { inputTokens: number; outputTokens: number };
  /** Per-criterion decisions from a validated response. */
  checks?: EvidenceVerificationCheck[];
  /** True when the generative verifier ran after this decision. */
  fallbackUsed: boolean;
  /** True when this decision judged a corrected draft. */
  recheck: boolean;
}

export const DEFAULT_CONFIG: Required<sportsclawConfig> = {
  provider: "anthropic",
  model: DEFAULT_MODELS.anthropic,
  maxTurns: 25,
  maxTokens: 16_384,
  systemPrompt: "",
  timeZone: "America/Los_Angeles",
  pythonPath: "python3",
  timeout: 60_000,
  env: {},
  verbose: false,
  routingMode: "soft_lock",
  routingMaxSkills: 2,
  routingAllowSpillover: 1,
  cacheEnabled: true,
  cacheTtlMs: 300_000,
  clarifyOnLowConfidence: true,
  clarifyThreshold: 0.5,
  skipFanProfile: false,
  allowTrading: false,
  thinkingBudget: 8192,
  tokenBudgets: {},
  parallelAgents: false,
  yoloMode: false,
  contextPruneThreshold: 80,
  dailyTokenBudget: 0,
  evidenceVerifier: {},
  routing: {},
  sampling: {},
  toolAllowlist: null,
  hostTools: {},
  groundingCheck: "off",
  answerFrom: "model",
  inference: { roles: {} },
  taskBrief: false,
  media: null,
};

// ---------------------------------------------------------------------------
// Provider-specific thinking/reasoning options builder
// ---------------------------------------------------------------------------

type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };
type ProviderOptionsMap = Record<string, { [key: string]: JSONValue }>;

export function buildProviderOptions(
  provider: LLMProvider,
  budget: number
): ProviderOptionsMap | undefined {
  if (budget <= 0) return undefined;
  switch (provider) {
    case "anthropic":
      return { anthropic: { thinking: { type: "enabled", budgetTokens: budget } } };
    case "openai": {
      const effort = budget <= 4096 ? "low" : budget <= 16384 ? "medium" : "high";
      return { openai: { reasoningEffort: effort } };
    }
    case "google":
      return { google: { thinkingConfig: { thinkingBudget: budget } } };
    case "azure-foundry": {
      // Azure Foundry resolves to either an OpenAI-style or Anthropic-style
      // model under the hood; the providerOptions key must match that
      // underlying provider's namespace ("openai" / "anthropic").
      const style = azureFoundryApiStyle({
        baseUrl: process.env.AZURE_FOUNDRY_BASE_URL,
        apiMode: process.env.AZURE_FOUNDRY_API_MODE as AzureFoundryApiMode | undefined,
      });
      if (style === "anthropic") {
        return { anthropic: { thinking: { type: "enabled", budgetTokens: budget } } };
      }
      const effort = budget <= 4096 ? "low" : budget <= 16384 ? "medium" : "high";
      return { openai: { reasoningEffort: effort } };
    }
    case "openai-compatible":
      // Reasoning controls are not portable across compatible servers, so none
      // are sent; the thinking budget has no effect for this provider.
      return undefined;
    case "gateway": {
      // The gateway hands each serving provider its own namespace, so one entry
      // per creator covers any model or fallback. Open-weight models keep their
      // provider default (AI SDK 6 has no shared reasoning option).
      const effort = budget <= 4096 ? "low" : budget <= 16384 ? "medium" : "high";
      return {
        anthropic: { thinking: { type: "enabled", budgetTokens: budget } },
        openai: { reasoningEffort: effort },
        google: { thinkingConfig: { thinkingBudget: budget } },
      };
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Tool definitions exposed to the LLM
// ---------------------------------------------------------------------------

export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  needsApproval?: (input: any) => boolean;
  connection?: string;
}

// ---------------------------------------------------------------------------
// Python bridge types
// ---------------------------------------------------------------------------

export interface PythonBridgeResult {
  success: boolean;
  data?: unknown;
  error?: string;
  stdout?: string;
  stderr?: string;
}

// ---------------------------------------------------------------------------
// Conversation / Turn types
// ---------------------------------------------------------------------------

export type Message = ModelMessage;

export interface TurnResult {
  /** Whether the agent has finished (no more tool calls pending) */
  done: boolean;
  /** The assistant text produced this turn */
  text: string;
  /** Number of tool calls executed this turn */
  toolCalls: number;
}

// ---------------------------------------------------------------------------
// Schema injection types (Phase 3)
// ---------------------------------------------------------------------------

/** Schema returned by `python3 -m sports_skills <sport> schema` */
export interface SportSchema {
  sport: string;
  version?: string;
  tools: SportToolDef[];
}

/** A single tool definition within a sport schema (Vercel AI SDK compatible) */
export interface SportToolDef {
  name: string;
  description: string;
  command: string;
  /** Vercel-compatible JSON Schema parameters (output by sports-skills v0.8+) */
  parameters: Record<string, unknown>;
  /** @deprecated Legacy field from sports-skills v0.7 — use `parameters` */
  input_schema?: Record<string, unknown>;
  needsApproval?: (input: any) => boolean;
  connection?: string;
}

// ---------------------------------------------------------------------------
// Memory options passed to engine.run()
// ---------------------------------------------------------------------------

/** An image attached to a user message (inbound vision). */
/** A video clip, an audio clip or a still image for one run (RunOptions.media). */
export interface MediaAttachment {
  kind: "video" | "audio" | "image";
  /** Base64-encoded data (without data URI prefix). */
  data: string;
  /** e.g. "video/mp4", "audio/wav", "image/jpeg"; must match kind. */
  mimeType: string;
}

export interface ImageAttachment {
  /** Base64-encoded image data (without data URI prefix) */
  data: string;
  /** MIME type of the image (e.g., "image/png", "image/jpeg", "image/webp") */
  mimeType: string;
  /** Optional filename for display purposes */
  filename?: string;
}

/** An image produced by the generate_image tool (outbound). */
export interface GeneratedImage {
  /** Base64-encoded image data */
  data: string;
  /** MIME type of the generated image */
  mimeType: string;
  /** The prompt used to generate the image */
  prompt: string;
  /** The provider that generated the image */
  provider: "openai" | "google" | "azure-foundry";
  /** The model that generated the image, when known. */
  model?: string;
}

/** A video produced by the generate_video tool (outbound). */
export interface GeneratedVideo {
  /** Base64-encoded video data */
  data: string;
  /** MIME type of the generated video */
  mimeType: string;
  /** The prompt used to generate the video */
  prompt: string;
  /** The provider that generated the video */
  provider: "openai" | "google";
}

export type ToolProgressEvent =
  | { type: "phase"; label: string }
  /** Timing marker only. No tool arguments, answer or user identifier. */
  | { type: "tool_budget" }
  | { type: "tool_start"; toolName: string; toolCallId: string; skillName?: string }
  | {
      type: "tool_finish";
      toolName: string;
      toolCallId: string;
      durationMs: number;
      success: boolean;
      skillName?: string;
      /** Model-provided tool arguments. */
      input?: unknown;
      /** Error text when the call failed. */
      error?: string;
      /** Length of the string output handed back to the model. */
      outputChars?: number;
      /** Whether the output was cut at TOOL_OUTPUT_CHAR_CAP. */
      truncated?: boolean;
    }
  | { type: "synthesizing" }
  /**
   * Answer text as the model writes it (RunOptions.streamText only), coalesced.
   * `step` counts model calls in the tool loop from 0: text of a step that ends in
   * tool calls is a preamble, so a delta with a new step replaces the draft.
   * The final answer may still differ (post-passes can rewrite it): the run's
   * result is authoritative.
   */
  | { type: "text_delta"; step: number; delta: string }
  /** Drop the streamed draft so far: the model call is being retried or replaced. */
  | { type: "text_reset" };

/**
 * A tool defined in the embedding application's own code (sportsclawConfig.hostTools).
 * No MCP server needed. Offered like any other tool and subject to toolAllowlist.
 */
export interface HostToolDef {
  description: string;
  /** JSON Schema for the tool's input object. */
  inputSchema: Record<string, unknown>;
  /** Returns text, or a value that is sent to the model as JSON. Throwing reports a tool error. */
  execute: (input: unknown, context: { abortSignal?: AbortSignal }) => unknown | Promise<unknown>;
}

/** A data block the host application supplies for one run (RunOptions.context). */
export interface HostContextBlock {
  /** Short name shown with the block, e.g. "official play-by-play". */
  label: string;
  content: string;
}

/** One tool result from a run, as the model received it. */
export interface RunToolResult {
  toolName: string;
  toolCallId: string;
  /** The arguments the model called the tool with. */
  input: unknown;
  /** The tool output the model saw (JSON-encoded when it was not text). */
  output: string;
  isError: boolean;
}

/**
 * How a run ended:
 * - "answer": the model's answer (possibly corrected by the evidence checker);
 * - "refusal": the model gave the engine's injection refusal (INJECTION_REFUSAL_TEXT);
 * - "withheld": the evidence checks replaced the answer with a "could not verify" reply;
 * - "engine_reply": the engine answered without the model (guide, routing refusal,
 *   cancellation, or no final response).
 */
export type RunOutcome = "answer" | "refusal" | "withheld" | "engine_reply";

/** Structured result of `runDetailed()`, captured before the next queued run starts. */
export interface RunResult {
  text: string;
  outcome: RunOutcome;
  toolResults: RunToolResult[];
  trace: RunTrace | null;
}

/** One prior turn of a caller-owned transcript. No system/developer/tool roles. */
export interface CallerHistoryEntry {
  role: "user" | "assistant";
  content: string;
}

export interface RunOptions {
  /** Caller mode leaves transcript ownership to the API caller; durable memory remains enabled. */
  historyMode?: "caller" | "engine";
  /**
   * Caller-owned prior turns (caller mode only), excluding the current prompt.
   * Restored as plain user/assistant messages; never persisted by the engine.
   */
  history?: CallerHistoryEntry[];
  /** User or thread ID for memory isolation. If omitted, memory is disabled. */
  userId?: string;
  /** Exactly one native agent ID to select explicitly for this run. */
  agentIds?: string[];
  /** Internal one-hop delegation marker. Delegated runs cannot spawn subagents. */
  delegationDepth?: 0 | 1;
  /**
   * Session ID for multi-turn conversation continuity.
   * When provided, the engine loads prior message history from the global
   * SessionStore, appends the new turn, and saves back after execution.
   * Format convention: `<platform>-<userId>` (e.g. "discord-123456").
   */
  sessionId?: string;
  /** Structured progress callback for tool execution tracking. */
  onProgress?: (event: ToolProgressEvent) => void;
  /**
   * Stream the main pass's answer text to onProgress as `text_delta` and
   * `text_reset` events. Off by default, so existing consumers see no new events.
   */
  streamText?: boolean;
  /** Abort signal for cancelling an in-flight run. */
  abortSignal?: AbortSignal;
  /** Image attachments from the user (vision input). */
  images?: ImageAttachment[];
  /**
   * Video and audio clips for this run. Provider "openai-compatible" sends them
   * as vLLM `video_url` / `audio_url` parts; "google" as file parts. Other
   * providers reject them before any model call.
   */
  media?: MediaAttachment[];
  /** Additional system prompt injected by the caller (e.g. relay user context). */
  systemPrompt?: string;
  /** IANA time zone for this run's local date and time (overrides sportsclawConfig.timeZone). */
  timeZone?: string;
  /**
   * Data the host supplies for this run: a labelled system-prompt section that is
   * not user input (not sanitized, never treated as an injection attempt) and a
   * source the generative evidence checker accepts. Never sent to the Jev verifier.
   */
  context?: HostContextBlock[];
  /** Platform the request arrived on (used by alert-subscription tools). */
  platform?: "telegram" | "discord" | "cli";
  /**
   * Asks a person to approve a gated tool call (write_file, execute_command, a
   * needsApproval tool) while the run waits, then returns their decision. The
   * call runs with exactly the arguments shown. Without it, only an interactive
   * CLI terminal can approve; everywhere else the gate denies.
   */
  requestApproval?: (action: string, description: string) => Promise<"allow-once" | "allow-always" | "deny">;
  /** Delivery target id for proactive alerts (e.g. Telegram chat_id). */
  chatId?: string;
  /** @deprecated Use onProgress instead */
  onSpinnerUpdate?: (msg: string) => void;
  /**
   * Opt-in `slip-turn-v1` request: the exact original user message and the
   * caller's stored revision. Requires `onSlipResult` and the server slip gates.
   */
  slip?: SlipTurnInput;
  /** Receives exactly one typed slip result per successful run with `slip`. */
  onSlipResult?: (result: SlipTurnResult) => void;
  /**
   * Opt-in `artifact-turn-v1` request: offers `submit_artifact` for this run.
   * Requires `onArtifactResult` and caller-owned history (`historyMode: "caller"`).
   */
  artifact?: ArtifactTurnInput;
  /** Receives exactly one typed artifact result per successful run with `artifact`. */
  onArtifactResult?: (result: ArtifactTurnResult) => void;
  /**
   * Opt-in `market-turn-v1` request: offers `cite_markets` for this run and
   * copies the cited markets from this run's own tool results. Requires `onMarketResult`.
   */
  market?: MarketTurnInput;
  /** Receives exactly one typed market result per successful run with `market`. */
  onMarketResult?: (result: MarketTurnResult) => void;
  /**
   * Opt-in `stat-turn-v1` request: offers `cite_stat_trend` for this run and
   * copies the charted games from this run's own game-log results. Requires `onStatResult`.
   */
  stat?: StatTurnInput;
  /** Receives exactly one typed stat result per successful run with `stat`. */
  onStatResult?: (result: StatTurnResult) => void;
  /**
   * Footage clearances for this run only (sportsclawConfig.media), added to media.clearances. Each is
   * tied to one source file's sha256. Set by the app starting the run; the model cannot supply one.
   */
  mediaClearances?: import("./media/types.js").MediaClearance[];
}

// ---------------------------------------------------------------------------
// MCP server configuration
// ---------------------------------------------------------------------------

export interface McpServerConfig {
  url: string;
  headers?: Record<string, string>;
  /** Whitelist of tool names to register. If omitted, all tools are registered. */
  tools?: string[];
  /** Per-server call timeout in ms (default: 30000) */
  timeoutMs?: number;
  /** Per-server connect timeout in ms (default: SPORTSCLAW_MCP_CONNECT_TIMEOUT_MS, else 10000) */
  connectTimeoutMs?: number;
  /** Server description injected into LLM system prompt for tool context */
  description?: string;
  /** Origin of this server config (e.g. "machina" when added via `sportsclaw machina connect`). */
  provider?: "machina";
  /**
   * Deployment-owned: keep this server's raw tools, description and pod
   * inventory away from the model. Only trusted in-process callers (e.g.
   * PodMemoryStorage via callToolDirect) can reach it. Fails closed: any value
   * other than absent or literal `false` is treated as internal-only.
   */
  internalOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Skill Guides
// ---------------------------------------------------------------------------

export interface SkillGuide {
  /** Directory name, e.g. "activation-radar" */
  id: string;
  /** Human-readable name from skill.yml */
  name: string;
  /** Short description from skill.yml */
  description: string;
  /** Raw SKILL.md content (portable guides: without the YAML frontmatter) */
  body: string;
  /** Real path of the skill directory (disk guides only) — root for references/ and scripts/ */
  dir?: string;
}

export interface RouteDecision {
  selectedSkills: string[];
  mode: "focused" | "ambiguous";
  confidence: number;
  reason: string;
  /** Query intent classified by the router (e.g. "live_scores", "standings") */
  intent?: string;
  /** True when the router determines the query needs a clarifying question */
  needsClarification?: boolean;
}

export interface RouteMeta {
  modelUsed: string | null;
  llmAttempted: boolean;
  llmSucceeded: boolean;
  llmDurationMs: number;
  /** Tokens spent by the LLM router call, when it ran. */
  llmUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  /** Present only on the opt-in routing path. Absent keeps old telemetry exact. */
  routing?: SkillRoutingMeta;
}

export interface RouteOutcome {
  decision: RouteDecision;
  meta: RouteMeta;
}

// ---------------------------------------------------------------------------
// AskUserQuestion — interactive halting (Sprint 2)
// ---------------------------------------------------------------------------

export interface AskUserOption {
  label: string;
  value: string;
}

export interface AskUserQuestionRequest {
  prompt: string;
  options: AskUserOption[];
  contextKey: string;
}

/** Persisted state when the engine suspends waiting for user input */
export interface SuspendedState {
  /** Platform identifier: "discord" | "telegram" | "cli" */
  platform: string;
  /** Platform-specific user ID */
  userId: string;
  /** The question posed to the user */
  question: AskUserQuestionRequest;
  /** ISO timestamp when the state was saved */
  createdAt: string;
  /** The original user prompt that led to this question */
  originalPrompt: string;
}

// ---------------------------------------------------------------------------
// Async Watcher Bus — condition-action triggers (Sprint 2)
// ---------------------------------------------------------------------------

export interface WatcherTask {
  id: string;
  /** Human-readable condition to check (e.g., "LeBron PTS >= 30") */
  condition: string;
  /** Action to take when condition is met (e.g., "Notify User") */
  action: string;
  /** Extra context for the watcher (game_id, player_id, etc.) */
  context: Record<string, unknown>;
  /** Platform + user ID for notification delivery */
  userId: string;
  /** "active" | "completed" | "expired" */
  status: "active" | "completed" | "expired";
  /** ISO timestamp when the task was created */
  createdAt: string;
  /** ISO timestamp when the task was completed (if applicable) */
  completedAt?: string;
}

// ---------------------------------------------------------------------------
// Universal Watcher — generic endpoint polling with structural diffing
// ---------------------------------------------------------------------------

/** A single field-level change detected between two snapshots. */
export interface WatchChange {
  /** JSON path to the changed field (e.g. "games.0.status") */
  path: string;
  before: unknown;
  after: unknown;
  type: "added" | "removed" | "modified";
}

/** Emitted when a watcher detects changes in its polled endpoint. */
export interface WatchEvent {
  watcherId: string;
  timestamp: string;
  sport: string;
  command: string;
  args?: Record<string, unknown>;
  changes: WatchChange[];
  changesSummary: string;
  snapshot: unknown;
}

// ---------------------------------------------------------------------------
// Proactive game presence — subscriptions & semantic events
// ---------------------------------------------------------------------------

export interface GameSubscription {
  userId: string;
  platform: "telegram" | "discord" | "cli";
  chatId: string;
  sport: string;
  team: string;
  createdAt: string;
}

export interface GameState {
  gameId: string;
  sport: string;
  home: string;
  away: string;
  homeScore: number;
  awayScore: number;
  status: "scheduled" | "in_progress" | "final" | "other";
  leader: "home" | "away" | "tie";
  /** The scoreboard's own status text, e.g. "Q4 2:31" or "88'", when it gives one. */
  detail?: string;
}

export type GameEventType = "game_start" | "score_change" | "lead_change" | "final";

export interface GameEvent {
  type: GameEventType;
  gameId: string;
  sport: string;
  state: GameState;
  scoreSignature: string;
  timestamp: string;
}

export type WatchOutputMode = "relay" | "stdout" | "file" | "callback";

/** Configuration for a single watcher instance. */
export interface WatcherConfig {
  /** Sport module to poll (e.g. "nba", "nfl", "soccer") */
  sport: string;
  /** Command within the sport module (e.g. "get_scoreboard", "get_standings") */
  command: string;
  /** Optional args passed to executePythonBridge */
  args?: Record<string, unknown>;
  /** Poll interval in seconds (default: 30, minimum: 5) */
  intervalSeconds: number;
  /** Where to send change events */
  output: WatchOutputMode;
  /** Relay channel name when output is "relay" (default: "watch") */
  channel?: string;
  /** File path when output is "file" */
  filePath?: string;
  /**
   * In-process sink used when `output === "callback"`. Invoked with each
   * WatchEvent on the same process/tick as detection — no external broker.
   * This is the local, self-contained transport the Momentum Explainer uses
   * for the demo (hosted relay stays a separate, opt-in path).
   */
  onEvent?: (event: WatchEvent) => void | Promise<void>;
}
