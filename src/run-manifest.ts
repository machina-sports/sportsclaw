/**
 * sportsclaw — Run manifest
 *
 * A run manifest records the configuration a response was produced under, so
 * any result can be traced back to an exact setup and two runs can be checked
 * for comparability.
 *
 * Two parts:
 *   - `config`: fields fixed before the run starts (provider, requested model,
 *     sampling pins, budgets, package versions, caller prompt hash, replay
 *     mode). `config_sha256` hashes exactly this block, so equal hashes mean
 *     comparable configurations.
 *   - `run`: what was observed during the run (served model, main system prompt
 *     hash, tools offered, provider warnings). These vary per prompt and per
 *     day (the system prompt carries the date), so they are excluded from
 *     `config_sha256`.
 *
 * The manifest never contains prompt text, credentials, or tool payloads —
 * only hashes and names. The one exception is `run.media_steps`: the inputs of
 * media story tool calls (artifact ids, line ids), strings capped at 200 characters, and for
 * story_draft_lines the whole brief (up to 2000 characters) and the lines the writer returned.
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { endpointHost } from "./openai-compatible.js";
import type { InferenceReceipt } from "./inference/receipt.js";
import type { LLMProvider, SamplingConfig } from "./types.js";

// Package metadata only: importing sports_skills itself takes about half a second.
export const SPORTS_SKILLS_VERSION_SCRIPT = [
  "import importlib.metadata as m",
  "try:",
  "    print(m.version('sports-skills'))",
  "except Exception:",
  "    from sports_skills import __version__",
  "    print(__version__)",
].join("\n");

export const RUN_MANIFEST_VERSION = 1;

const MAX_SEED = 2_147_483_647;

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/**
 * Validate sampling pins. Throws with a user-facing message on invalid input
 * rather than letting a provider silently clamp or reject the value.
 */
export function validateSampling(sampling: SamplingConfig | undefined): SamplingConfig {
  const out: SamplingConfig = {};
  if (!sampling) return out;
  const { temperature, seed } = sampling;
  if (temperature !== undefined) {
    if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new Error(`temperature must be a number between 0 and 2 (got ${String(temperature)})`);
    }
    out.temperature = temperature;
  }
  if (seed !== undefined) {
    if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
      throw new Error(`seed must be an integer between 0 and ${MAX_SEED} (got ${String(seed)})`);
    }
    out.seed = seed;
  }
  return out;
}

/** Only the pins that are set, ready to spread into a generateText call. */
export function samplingCallOptions(sampling: SamplingConfig): { temperature?: number; seed?: number } {
  return {
    ...(sampling.temperature !== undefined ? { temperature: sampling.temperature } : {}),
    ...(sampling.seed !== undefined ? { seed: sampling.seed } : {}),
  };
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** JSON with object keys sorted at every level, so hashes ignore key order. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (typeof v === "function" || v === undefined) continue;
      out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/**
 * Hash the tool surface offered to the model: each offered tool's name,
 * description and JSON schema (when the tool exposes one). Order-insensitive.
 */
export function hashToolSurface(tools: Record<string, unknown>, offered: readonly string[]): string {
  const surface = [...new Set(offered)].sort().map((name) => {
    const t = (tools[name] ?? {}) as { description?: unknown; inputSchema?: { jsonSchema?: unknown } };
    return {
      name,
      description: typeof t.description === "string" ? t.description : null,
      schema: t.inputSchema && typeof t.inputSchema === "object" ? (t.inputSchema.jsonSchema ?? null) : null,
    };
  });
  return sha256(stableStringify(surface));
}

// ---------------------------------------------------------------------------
// Provider warnings
// ---------------------------------------------------------------------------

/** Flatten AI SDK call warnings into stable, deduplicated strings. */
export function formatProviderWarnings(steps: ReadonlyArray<{ warnings?: unknown }> | undefined): string[] {
  const seen = new Set<string>();
  for (const step of steps ?? []) {
    const warnings = Array.isArray(step?.warnings) ? step.warnings : [];
    for (const w of warnings as Array<Record<string, unknown>>) {
      const kind = typeof w?.type === "string" ? w.type : "warning";
      const subject = w?.feature ?? w?.setting ?? w?.tool ?? w?.message;
      const details = typeof w?.details === "string" ? `: ${w.details}` : "";
      seen.add(`${kind}${subject !== undefined ? ` ${String(subject)}` : ""}${details}`);
    }
  }
  return [...seen].sort();
}

// ---------------------------------------------------------------------------
// Run trace (observed during engine.run)
// ---------------------------------------------------------------------------

export interface RunTrace {
  /** Model id reported by the provider response, when available. */
  servedModelId?: string;
  /** SHA-256 of the effective main-loop system prompt (varies per prompt/day). */
  mainSystemPromptSha256?: string;
  /** Tool names offered to the model in the main loop, sorted. */
  offeredTools: string[];
  /** Hash of offered tool names, descriptions and schemas. */
  toolSurfaceSha256: string;
  /** Deduplicated provider warnings, e.g. an ignored seed or temperature. */
  providerWarnings: string[];
  /** Whether the parallel-agents path produced the response. */
  parallelAgents: boolean;
  /** Skills the router selected for this prompt, sorted. Absent when the run was not routed. */
  routedSkills?: string[];
  /** Whether the LLM router call returned a usable decision. Absent when it did not run. */
  routeLlmSucceeded?: boolean;
  /** Total tokens per model pass in this run (router, main, verification, ...). */
  passTokens?: Record<string, number>;
  /** What the evidence check did to the answer. Absent when it did not run. */
  verification?: { outcome: VerificationOutcome; draftBeforeCorrection?: string; flaggedClaims?: string[] };
  /** Deterministic number grounding (sportsclawConfig.groundingCheck). Absent when it is off. */
  numberGrounding?: {
    action: "flag" | "correct" | "withhold";
    unsupported: string[];
    draft?: string;
    /** "correct": whether the rewrite replaced the draft, what it still could not ground, and how long it took. */
    corrected?: boolean;
    remaining?: string[];
    latencyMs?: number;
  };
  /**
   * Set when code wrote data from the turn's tool results into the answer (sportsclawConfig.answerFrom).
   * `facts` is what code wrote; `draft` is the model's answer when the data replaced it, and `unsupported`
   * the numbers in that draft no source contains.
   */
  dataAnswer?: { tools: string[]; facts: string; draft?: string; unsupported?: string[] };
  /**
   * Media story tool calls in call order (sportsclawConfig.media): the tool, its input (strings capped at
   * 200 characters; story_draft_lines' brief is kept whole), the artifact ids it produced, and the job it
   * started or read. A story_draft_lines step also has `output`: the lines the writer returned and whose
   * writing guide it was given. A refused call has `refused` (its error_code) and no artifact ids. Absent when the run had no media tools; empty when none
   * was called.
   */
  mediaSteps?: MediaStepRecord[];
  /** Receipts of the media tools' model calls (writer, speech, role proxy). Absent when the run had no media tools. */
  mediaReceipts?: InferenceReceipt[];
}

/** One media tool call (see RunTrace.mediaSteps). */
export interface MediaStepRecord {
  tool: string;
  artifactIds: string[];
  jobId?: string;
  /** media_job_start: the jobs the started job runs after. */
  after?: string[];
  /** story_check_lines: the checker that ran ("<skill>/check-lines" or "built-in"). */
  checker?: string;
  /** The error_code of a refused call; absent when it succeeded. */
  refused?: string;
  /** story_draft_lines: `{ lines, writingGuide? }`, what the writer returned and the guide it was given. */
  output?: unknown;
  input: unknown;
}

/**
 * kept: checked, nothing flagged; flagged: discrepancies found, draft kept (default checker); corrected: rewritten
 * (opt-in Jev verifier); withheld: replaced by "could not verify"; unverified: the check could not run.
 */
export type VerificationOutcome = "kept" | "flagged" | "corrected" | "withheld" | "unverified";

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface RunManifestConfig {
  sportsclaw_version: string;
  sports_skills_version: string | null;
  /**
   * Where the installed sports-skills came from (PEP 610 direct_url.json):
   * a VCS commit or a local path. Absent for an index install, so those
   * config_sha256 values are unchanged.
   */
  sports_skills_source?: SportsSkillsSource;
  provider: LLMProvider;
  model: string;
  sampling: SamplingConfig;
  max_output_tokens: number;
  max_turns: number;
  thinking_budget: number;
  caller_system_prompt_sha256: string | null;
  replay_mode: string;
  tool_allowlist: string[] | null;
  /**
   * Bench-only harness settings (arm, per-case timeout, baseline tool scope).
   * Absent for one-shot queries, so their config_sha256 is unchanged.
   */
  bench?: BenchManifestConfig;
  /** Host of a custom provider endpoint, or null for the provider's default. */
  endpoint_host: string | null;
}

export interface RunManifest {
  manifest_version: number;
  config_sha256: string;
  config: RunManifestConfig;
  run: {
    served_model_id: string | null;
    main_system_prompt_sha256: string | null;
    offered_tools: string[];
    tool_surface_sha256: string | null;
    provider_warnings: string[];
    parallel_agents: boolean;
    routed_skills: string[] | null;
    route_llm_ok: boolean | null;
    pass_tokens: Record<string, number> | null;
    verification: { outcome: VerificationOutcome; draft_before_correction: string | null; flagged_claims: string[] | null } | null;
    /** The deterministic number check's result, when it found numbers no source contains. */
    number_grounding: {
      action: "flag" | "correct" | "withhold"; unsupported: string[]; draft: string | null; corrected?: boolean; remaining?: string[];
    } | null;
    /** What code wrote into the answer from the tool data, and the model's draft when the data replaced it. */
    data_answer: { tools: string[]; facts: string; draft: string | null; unsupported: string[] | null } | null;
    /** Media story steps in call order (null when the run had no media tools). */
    media_steps: MediaStepRecord[] | null;
    /** Sanitized receipts of the media tools' model calls (null when there were none). */
    media_receipts: InferenceReceipt[] | null;
  } | null;
}

export interface BenchManifestConfig {
  arm: string;
  case_timeout_s: number;
  tool_output_char_cap: number;
  skills?: string[];
}

export interface BuildRunManifestInput {
  sportsclawVersion: string;
  sportsSkillsVersion?: string | null;
  sportsSkillsSource?: SportsSkillsSource | null;
  provider: LLMProvider;
  model: string;
  sampling: SamplingConfig;
  maxOutputTokens: number;
  maxTurns: number;
  thinkingBudget: number;
  callerSystemPrompt?: string;
  toolAllowlist?: string[] | null;
  bench?: BenchManifestConfig;
  env?: Record<string, string | undefined>;
  trace?: RunTrace | null;
}

export function buildRunManifest(input: BuildRunManifestInput): RunManifest {
  const env = input.env ?? process.env;
  const config: RunManifestConfig = {
    sportsclaw_version: input.sportsclawVersion,
    sports_skills_version: input.sportsSkillsVersion ?? null,
    ...(input.sportsSkillsSource ? { sports_skills_source: { ...input.sportsSkillsSource } } : {}),
    provider: input.provider,
    model: input.model,
    sampling: samplingCallOptions(input.sampling),
    max_output_tokens: input.maxOutputTokens,
    max_turns: input.maxTurns,
    thinking_budget: input.thinkingBudget,
    caller_system_prompt_sha256: input.callerSystemPrompt ? sha256(input.callerSystemPrompt) : null,
    replay_mode: (env.SPORTS_SKILLS_REPLAY ?? "off").trim().toLowerCase() || "off",
    tool_allowlist: input.toolAllowlist ? [...new Set(input.toolAllowlist)].sort() : null,
    endpoint_host: endpointHost(input.provider, env),
    ...(input.bench
      ? {
          bench: {
            arm: input.bench.arm,
            case_timeout_s: input.bench.case_timeout_s,
            tool_output_char_cap: input.bench.tool_output_char_cap,
            ...(input.bench.skills ? { skills: [...new Set(input.bench.skills)].sort() } : {}),
          },
        }
      : {}),
  };
  const trace = input.trace;
  return {
    manifest_version: RUN_MANIFEST_VERSION,
    config_sha256: sha256(stableStringify(config)),
    config,
    run: trace
      ? {
          served_model_id: trace.servedModelId ?? null,
          main_system_prompt_sha256: trace.mainSystemPromptSha256 ?? null,
          offered_tools: [...trace.offeredTools],
          tool_surface_sha256: trace.toolSurfaceSha256 ?? null,
          provider_warnings: [...trace.providerWarnings],
          parallel_agents: trace.parallelAgents,
          routed_skills: trace.routedSkills ? [...trace.routedSkills] : null,
          route_llm_ok: trace.routeLlmSucceeded ?? null,
          pass_tokens: trace.passTokens ? { ...trace.passTokens } : null,
          verification: trace.verification
            ? {
                outcome: trace.verification.outcome,
                draft_before_correction: trace.verification.draftBeforeCorrection ?? null,
                flagged_claims: trace.verification.flaggedClaims ? [...trace.verification.flaggedClaims] : null,
              }
            : null,
          number_grounding: trace.numberGrounding
            ? {
                action: trace.numberGrounding.action, unsupported: [...trace.numberGrounding.unsupported], draft: trace.numberGrounding.draft ?? null,
                ...(trace.numberGrounding.corrected !== undefined ? { corrected: trace.numberGrounding.corrected } : {}),
                ...(trace.numberGrounding.remaining ? { remaining: [...trace.numberGrounding.remaining] } : {}),
              }
            : null,
          data_answer: trace.dataAnswer
            ? {
                tools: [...trace.dataAnswer.tools],
                facts: trace.dataAnswer.facts,
                draft: trace.dataAnswer.draft ?? null,
                unsupported: trace.dataAnswer.unsupported ? [...trace.dataAnswer.unsupported] : null,
              }
            : null,
          media_steps: trace.mediaSteps
            ? trace.mediaSteps.map((s) => ({
                tool: s.tool,
                artifactIds: [...s.artifactIds],
                ...(s.jobId !== undefined ? { jobId: s.jobId } : {}),
                ...(s.after !== undefined ? { after: [...s.after] } : {}),
                ...(s.checker !== undefined ? { checker: s.checker } : {}),
                ...(s.refused !== undefined ? { refused: s.refused } : {}),
                ...(s.output !== undefined ? { output: structuredClone(s.output) } : {}),
                input: structuredClone(s.input),
              }))
            : null,
          media_receipts: trace.mediaReceipts?.length ? trace.mediaReceipts.map((r) => ({ ...r })) : null,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// sports-skills version
// ---------------------------------------------------------------------------

/** Installed sports-skills version from the configured interpreter, or null. */
export function readSportsSkillsVersion(pythonPath: string, timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-c", SPORTS_SKILLS_VERSION_SCRIPT],
      { encoding: "utf-8", timeout: timeoutMs },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const version = (stdout ?? "").trim();
        resolve(version || null);
      },
    );
  });
}

export interface SportsSkillsSource {
  /** `<vcs>+<url>@<commit>` for a VCS install, otherwise the recorded URL (e.g. `file://<path>`). */
  url: string;
  /** Present (true) for an editable install. */
  editable?: true;
}

const DIRECT_URL_SCRIPT = [
  "import importlib.metadata as m",
  'print(m.distribution("sports-skills").read_text("direct_url.json") or "")',
].join("\n");

/**
 * Where the interpreter's sports-skills was installed from, read from its
 * PEP 610 `direct_url.json`. Null for an index install, a missing package, or
 * unreadable metadata. Credentials in the URL are dropped.
 */
export function readSportsSkillsSource(pythonPath: string, timeoutMs = 10_000): Promise<SportsSkillsSource | null> {
  return new Promise((resolve) => {
    execFile(pythonPath, ["-c", DIRECT_URL_SCRIPT], { encoding: "utf-8", timeout: timeoutMs }, (error, stdout) => {
      resolve(error ? null : parseDirectUrl((stdout ?? "").trim()));
    });
  });
}

function parseDirectUrl(text: string): SportsSkillsSource | null {
  if (!text) return null;
  let data: { url?: unknown; vcs_info?: { vcs?: unknown; commit_id?: unknown }; dir_info?: { editable?: unknown } };
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data.url !== "string" || !data.url) return null;
  const url = withoutCredentials(data.url);
  const vcs = data.vcs_info;
  if (vcs && typeof vcs.vcs === "string" && typeof vcs.commit_id === "string") {
    const base = url.startsWith(`${vcs.vcs}+`) ? url : `${vcs.vcs}+${url}`;
    return { url: `${base}@${vcs.commit_id}` };
  }
  return { url, ...(data.dir_info?.editable === true ? { editable: true as const } : {}) };
}

function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Whether the interpreter's sports-skills has record/replay (`sports_skills._replay`). */
export function pythonSupportsReplay(pythonPath: string, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-c", "import sports_skills._replay"],
      { encoding: "utf-8", timeout: timeoutMs },
      (error) => resolve(!error),
    );
  });
}

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------

/**
 * Remove `--temperature` / `--seed` (either `--flag value` or `--flag=value`)
 * from `args` in place and return the validated pins. Throws on a missing or
 * invalid value.
 */
export function takeSamplingArgs(args: string[]): SamplingConfig {
  const raw: SamplingConfig = {};
  for (const name of ["temperature", "seed"] as const) {
    const flag = `--${name}`;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      let value: string | undefined;
      if (arg === flag) {
        value = args[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`${flag} requires a value`);
        }
        args.splice(i, 2);
      } else if (arg.startsWith(`${flag}=`)) {
        value = arg.slice(flag.length + 1);
        args.splice(i, 1);
      } else {
        continue;
      }
      if (value.trim() === "") throw new Error(`${flag} requires a value`);
      const parsed = Number(value);
      raw[name] = parsed;
      if (Number.isNaN(parsed)) {
        throw new Error(`${flag} must be a number (got ${JSON.stringify(value)})`);
      }
      i--;
    }
  }
  return validateSampling(raw);
}
