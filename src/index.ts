#!/usr/bin/env node
/**
 * sportsclaw Engine — CLI Entry Point
 *
 * Subcommands:
 *   sportsclaw add <sport>       — Inject a sport schema from the Python package
 *   sportsclaw remove <sport>    — Remove a previously added sport schema
 *   sportsclaw list [--json]     — List all installed schemas and support modules
 *   sportsclaw init              — Bootstrap all 14 default sport schemas
 *   sportsclaw chat              — Start an interactive conversation (REPL)
 *   sportsclaw doctor            — Check setup and diagnose issues
 *   sportsclaw channels          — Configure Discord & Telegram tokens
 *   sportsclaw listen <platform> — Start a Discord or Telegram listener
 *   sportsclaw start <platform> — Start a listener as a background daemon
 *   sportsclaw stop <platform>  — Stop a running daemon
 *   sportsclaw status           — Show daemon status
 *   sportsclaw logs <platform>  — Tail daemon log output
 *   sportsclaw mcp add <url>        — Connect an MCP server
 *   sportsclaw mcp remove <name>   — Disconnect an MCP server
 *   sportsclaw mcp list            — List configured MCP servers
 *   sportsclaw watch <sport> <cmd> — Watch an endpoint for realtime changes
 *   sportsclaw watch --config=... — Run multiple watchers from config file
 *   sportsclaw plugin install <name> — Install an optional plugin (e.g. auto-clipper)
 *   sportsclaw plugin list        — List installed plugins
 *   sportsclaw "<prompt>"        — Run a one-shot query (default)
 *
 * Or import as a library:
 *   import { sportsclawEngine } from "sportsclaw-engine-core";
 *   const engine = new sportsclawEngine();
 *   const answer = await engine.run("What are today's NBA scores?");
 */

// Filter only the AI SDK "reasoningEffort not supported" warning that fires
// when talking to OpenAI-compatible NIM endpoints that don't honor it (the
// engine still works — the param is silently dropped). All other SDK warnings
// pass through unchanged so future deprecations stay visible.
{
  const originalWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    const msg = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
    if (msg.includes('"reasoningEffort" is not supported')) return;
    originalWarn(...args);
  };
}

// Unified inference boundary — first-class library API. Runtime model calls
// (generation, streaming, native images, typed Jev decisions) go through these.
export {
  generate as generateInference,
  stream as streamInference,
  image as imageInference,
  INFERENCE_ERROR_CODES,
  type InferenceContext,
  type InferenceErrorCode,
  type InferenceKind,
  type InferenceReceipt,
  type InferenceRouteLabel,
  type InferenceStatus,
} from "./inference/run.js";
export { decide as decideInference } from "./inference/decide.js";
export { INFERENCE_PURPOSES } from "./inference/receipt.js";

import { WEB_FETCH_TOOL } from "./web-fetch.js";
import { WEB_SEARCH_TOOL, webSearchMode } from "./web-search.js";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFile, execFileSync } from "node:child_process";
import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Transform, type TransformCallback } from "node:stream";
import { text } from "node:stream/consumers";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { formatResponse } from "./formatters/index.js";
import { saveImageToDisk, saveVideoToDisk } from "./utils.js";
import { sportsclawEngine } from "./engine.js";
import {
  buildRunManifest,
  pythonSupportsReplay,
  readSportsSkillsSource,
  readSportsSkillsVersion,
  takeSamplingArgs,
} from "./run-manifest.js";
import { BENCH_USAGE, parseBenchArgs, parseDataset, runBench, unknownTools, withoutExcludedSkills } from "./bench.js";
import {
  JUDGE_COMPARE_USAGE,
  judgeMedia,
  parseJudgeCases,
  parseJudgeCompareArgs,
  runJudgeCompare,
  type JudgeCompareArgs,
  type JudgeCompareReport,
} from "./judge-compare.js";
import { createDecisionProvider } from "./inference/judge.js";
import { MemoryManager, createMemoryStorage } from "./memory.js";
import {
  fetchSportSchema,
  saveSchema,
  removeSchema,
  listSchemas,
  loadAllSchemas,
  summarizeInstalledSchemas,
  getSchemaDir,
  bootstrapDefaultSchemas,
  assertDefaultBootstrapComplete,
  ensureSportsSkills,
  getInstalledSportsSkillsVersionCached,
  getCachedSchemaVersion,
  DEFAULT_SKILLS,
} from "./schema.js";
import type { ToolProgressEvent, McpServerConfig, RunOptions } from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { validateCallerHistory, validateSessionId } from "./caller-history.js";
import { parseSlipTurnInput, type SlipTurnResult } from "./slip-output.js";
import { parseArtifactTurnInput, type ArtifactTurnResult } from "./artifact-output.js";
import { parseMarketTurnInput, type MarketTurnResult } from "./market-cards.js";
import { parseStatTurnInput, type StatTurnResult } from "./stat-cards.js";
import {
  loadConfig,
  resolveConfig,
  applyConfigToEnv,
  runConfigFlow,
  runChannelsFlow,
  runSportSelectionFlow,
  writeEnvVar,
  parseEnvFile,
  ENV_PATH,
  ASCII_LOGO,
  PROVIDER_ENV,
} from "./config.js";
import {
  buildSportsSkillsRepairCommand,
  checkPythonVersion,
  ensureVenv,
  MIN_PYTHON_VERSION,
} from "./python.js";
import {
  bootstrapDefaultAgents,
  needsAgentBootstrap,
  loadAgent,
  listAgents,
  createAgent,
  updateAgent,
  inactivateAgent,
  getAgentsDir,
} from "./agents.js";
import {
  generateReport as generateAnalyticsReport,
  getAggregateStats,
  getToolMetrics,
} from "./analytics.js";
import { cmdPlugin } from "./plugin.js";
import { cmdClip } from "./clipper.js";
import { probeRuntimeProvenance } from "./runtime-provenance.js";
import { buildSubprocessEnv } from "./bridge.js";
import { cmdHighlights } from "./highlights/cli.js";
import {
  daemonStart,
  daemonStop,
  daemonStatus,
  daemonRestart,
  daemonLogs,
  isValidPlatform,
  platformRequiresJobId,
  type DaemonPlatform,
} from "./daemon.js";
import { cmdOperate } from "./operate.js";
import { cmdOpenshell } from "./openshell-cli.js";
import { cmdQuickstart } from "./quickstart.js";
import { bundleSha256 } from "./media/bundle.js";
import { cmdMachina } from "./machina.js";
import { cmdGames } from "./games.js";
import { cmdPremierLeagueRecap } from "./premier-league-recap.js";
import { runSetup } from "./setup.js";
import {
  resolveAnthropicAuth,
  setAnthropicAuthMethod,
  getAuthMethods,
} from "./credentials.js";
import { inspectClaudeCodeSession } from "./anthropic-oauth.js";
import {
  loadMcpConfigs,
  saveMcpConfigs,
  removeMcpConfig,
  getMcpConfigPath,
  mcpEnvKey,
  isValidMcpServerName,
  envKeyCollision,
  McpManager,
} from "./mcp.js";
import { WatchManager } from "./watch.js";
import type { WatchOutputMode, WatcherConfig } from "./types.js";

const require = createRequire(import.meta.url);
const PKG_VERSION: string = require("../package.json").version;

// ---------------------------------------------------------------------------
// Re-exports for library usage
// ---------------------------------------------------------------------------

export { sportsclawEngine, isHalt, isToolCallPart } from "./engine.js";
export type { ToolCallPart } from "./engine.js";
export {
  TOOL_SPECS,
  ToolRegistry,
  executePythonBridge,
} from "./tools.js";
export type { ToolCallInput, ToolCallResult } from "./tools.js";
export {
  fetchSportSchema,
  saveSchema,
  removeSchema,
  listSchemas,
  loadAllSchemas,
  bootstrapDefaultSchemas,
  ensureSportsSkills,
  DEFAULT_SKILLS,
  SKILL_DESCRIPTIONS,
  getInstalledVsAvailable,
  getInstalledSportsSkillsVersion,
  getCachedSchemaVersion,
} from "./schema.js";
export { MemoryManager, getMemoryDir } from "./memory.js";
export {
  checkPythonVersion,
  findBestPython,
  checkPrerequisites,
  ensureVenv,
  isVenvSetup,
  getVenvPythonPath,
  getVenvDir,
  MIN_PYTHON_VERSION,
} from "./python.js";
export type { PythonVersionResult, PrerequisiteStatus, EnsureVenvResult } from "./python.js";
export {
  createPremierLeagueRecap,
  extractScheduleFixtures,
  selectTargetMatchweek,
} from "./premier-league-recap.js";
export type {
  RecapDependencies,
  RecapFixture,
  RecapOptions,
  RecapResult,
} from "./premier-league-recap.js";
export {
  loadAgents,
  loadAgent,
  listAgents,
  listAgentIds,
  createAgent,
  updateAgent,
  inactivateAgent,
  bootstrapDefaultAgents,
  getAgentsDir,
} from "./agents.js";
export type { AgentDef, CreateAgentInput, UpdateAgentInput } from "./agents.js";
export {
  loadConfig,
  saveConfig,
  resolveConfig,
  applyConfigToEnv,
  runConfigFlow,
  runChannelsFlow,
  runSportSelectionFlow,
  SPORTS_SKILLS_DISCLAIMER,
} from "./config.js";
export type { CLIConfig, ResolvedConfig } from "./config.js";
export type {
  LLMProvider,
  sportsclawConfig,
  RunOptions,
  RunOutcome,
  RunResult,
  RunToolResult,
  HostContextBlock,
  HostToolDef,
  MediaAttachment,
  ToolProgressEvent,
  ToolSpec,
  PythonBridgeResult,
  TurnResult,
  SportSchema,
  SportToolDef,
  AskUserOption,
  AskUserQuestionRequest,
  SuspendedState,
  WatcherTask,
  WatchEvent,
  WatchChange,
  WatcherConfig,
  WatchOutputMode,
  ImageAttachment,
  GeneratedImage,
  GeneratedVideo,
} from "./types.js";

// Sprint 2 modules
export {
  AskUserQuestionHalt,
  saveSuspendedState,
  loadSuspendedState,
  clearSuspendedState,
} from "./ask.js";
export { isGuideIntent, generateGuideResponse } from "./guide.js";
export { INJECTION_REFUSAL_TEXT } from "./security.js";
export {
  BUILD_BRIEF_MAX_BYTES,
  BUILD_BRIEF_SCHEMA_VERSION,
  parseBuildBrief,
  renderBuildBrief,
} from "./build-brief.js";
export type {
  BuildBrief,
  BuildBriefValidationContext,
  JsonObject,
  JsonValue,
} from "./build-brief.js";
export {
  buildFactoryArgv,
  parseFactoryJobId,
  prepareGamesBuild,
  submitGamesBuild,
} from "./games.js";
export {
  createTask,
  listTasks,
  completeTask,
  deleteTask,
  expireOldTasks,
} from "./taskbus.js";

// Universal Watcher
export {
  Watcher,
  WatchManager,
  computeWatcherId,
  structuralDiff,
} from "./watch.js";

// Bracket Builder
export {
  createBracket, loadBracket, listBrackets, deleteBracket,
  makePick, getBracketProgress, getNextMatchups,
  REGIONS, ROUND_NAMES,
} from "./bracket.js";
export type { BracketTeam, BracketMatchup, BracketSession } from "./bracket.js";
export { applySimulationToBracket, autoFillBracketFromSim } from "./bracket.js";

// Monte Carlo bracket simulation
export { simulateBracket, fetchTournamentField } from "./bracket-sim.js";

// Buttons — sport detection, contextual follow-ups, sport picker menus
export {
  detectSport,
  detectLeague,
  getButtons,
  getFilteredButtons,
  getFollowUpPrompt,
  getQuickActionPrompt,
  getSportDisplayName,
  SPORT_MENU_ROWS,
  SPORT_QUICK_ACTION_ROWS,
} from "./buttons.js";
export type { DetectedSport, DetectedLeague, ButtonDef, MenuButtonDef } from "./buttons.js";
export type { SimTeam, SimConfig, SimulationResult } from "./bracket-sim.js";

// Sprint 3: Subagent spawning
export {
  subagentManager,
  SubagentManager,
} from "./subagent.js";
export type { SubagentTask, SubagentResult, SubagentResultHandler } from "./subagent.js";

// Sprint 3: Heartbeat & Cron
export {
  heartbeatService,
  HeartbeatService,
} from "./heartbeat.js";
export type { CronJob, HeartbeatEvent, HeartbeatEventHandler } from "./heartbeat.js";

// Daemon management
export {
  daemonStart,
  daemonStop,
  daemonStatus,
  daemonLogs,
  isValidPlatform,
} from "./daemon.js";
export type { DaemonPlatform } from "./daemon.js";

// AI-native setup wizard
export { runSetup } from "./setup.js";

// TV Operator Contracts
export {
  FRESHNESS_CLASSES,
  MATCH_MOMENT_TYPES,
  MATCH_MOMENT_SOURCES,
  buildHealthSnapshot,
  validateHealthSnapshot,
  validatePlaylistBlock,
  validatePlaylistManifest,
  validateLiveContentMeta,
  validateManifestCoverage,
  validateMatchMoment,
} from "./schema/tv.js";
export { readMarketCardEvent } from "./market-cards.js";
export { MACHINA_SPORTS_SCHEMA_KEY, MACHINA_SPORTS_SCHEMA_VERSIONS, machinaIdKind, readMachinaSportsEvent } from "./schema/machina-sports.js";
export type { MachinaAction, MachinaParticipant, MachinaRef, MachinaRights, MachinaSportsEvent } from "./schema/machina-sports.js";
export type {
  FreshnessClass,
  ReviewState,
  FallbackPolicy,
  PlaylistBlock,
  PlaylistManifest,
  ChannelState,
  OnAirBlock,
  OnAirState,
  DecisionRecord,
  AgentRunRecord,
  HealthSnapshot,
  HealthSnapshotInput,
  IncidentRecord,
  MatchMoment,
  MatchMomentType,
  MatchMomentSource,
  ValidationResult,
  ManifestCoverageOptions,
} from "./schema/tv.js";

// Inference Role Contracts + Router
export { MODEL_ROLES, isModelRole } from "./inference/model-roles.js";
export type { ModelRole } from "./inference/model-roles.js";
export {
  INFERENCE_ROUTES,
  INFERENCE_TASK_SOURCES,
  validateInferenceTaskEnvelope,
  validateInferenceTrace,
} from "./inference/inference-task.js";
export type {
  InferenceRoute,
  InferenceTaskSource,
  InferenceTaskEnvelope,
  InferenceTrace,
  InferenceResult,
} from "./inference/inference-task.js";
export {
  ROLE_LOCALITIES,
  ROLE_ACCELERATORS,
  validateModelRoleRouterConfig,
  invokeModelRole,
  InferenceRouteError,
} from "./inference/model-role-router.js";
export type {
  RoleLocality,
  RoleAccelerator,
  ModelRoleRouteConfig,
  ModelRoleRouterConfig,
  InvokeModelRoleArgs,
} from "./inference/model-role-router.js";

// Ledger Storage Abstraction
export { FileLedgerStorage } from "./ledger.js";
export type { LedgerStorage } from "./ledger.js";

// Decision Ledger Primitives
export {
  validateDecisionRecord,
  serializeDecisionRecord,
  parseDecisionRecordLine,
  appendDecisionRecord,
  readDecisionLedger,
  readLatestDecisionRecords,
  FileDecisionLedger,
} from "./decision-ledger.js";

// Operator Run Record Primitives
export {
  validateAgentRunRecord,
  serializeAgentRunRecord,
  parseAgentRunRecordLine,
  appendAgentRunRecord,
  readAgentRunLedger,
  readLatestAgentRunRecords,
  FileAgentRunLedger,
} from "./operator-runs.js";

// Incident Log Primitives
export {
  validateIncidentRecord,
  serializeIncidentRecord,
  parseIncidentRecordLine,
  appendIncidentRecord,
  readIncidentLog,
  readLatestIncidentRecords,
  FileIncidentLedger,
} from "./incident-log.js";

// Tool-call Guardrails
export {
  ToolGuardController,
  DEFAULT_IDEMPOTENT_TOOLS,
  DEFAULT_MUTATING_TOOLS,
  hashCanonical,
  digestResult,
} from "./guardrails.js";
export type {
  ToolCallSignature,
  ToolGuardOptions,
  BeforeCallDecision,
  GuardrailDetail,
} from "./guardrails.js";

// Decision providers — typed Choice/Score/Noul questions over one shared state,
// answered by Jev or Gemini. Standalone: no engine, no generative key, no network on import.
export {
  JevDecisionClient,
  DECISION_LIMITS,
  DEFAULT_JEV_MODEL,
  JEV_ENDPOINT,
} from "./decision-client.js";
export {
  GeminiDecisionClient,
  DEFAULT_GEMINI_DECISION_MODEL,
  GEMINI_DECISIONS_ENDPOINT,
} from "./gemini-decision-client.js";
export type { GeminiDecisionClientConfig } from "./gemini-decision-client.js";
export { createDecisionProvider, JUDGE_PROVIDERS } from "./inference/judge.js";
// Speech — text in, WAV out, on a route chosen in config (a server you run or a hosted service).
export {
  synthesizeSpeech,
  speechText,
  speechConfigIssue,
  SpeechRouteError,
  SPEECH_FORMATS,
  SPEECH_LIMITS,
  SPEECH_ROUTES,
} from "./inference/speech.js";
export type {
  SpeechFormat,
  SpeechResult,
  SpeechRoute,
  SpeechRouteConfig,
  SpeechTrace,
  SynthesizeSpeechArgs,
} from "./inference/speech.js";
// Media stories — the agent's media tools (sportsclawConfig.media) and the parts they are built from.
export * from "./media/index.js";
export type { JudgeConfig, JudgeSeams } from "./inference/judge.js";
export type {
  ChoiceAnswer,
  ChoiceQuestion,
  DecisionAnswer,
  DecisionCallOptions,
  DecisionDataPolicy,
  DecisionFailure,
  DecisionImage,
  DecisionMedia,
  DecisionVideo,
  DecisionJsonValue,
  DecisionKindCounts,
  DecisionProvider,
  DecisionProviderName,
  DecisionQuestion,
  DecisionReasonCode,
  DecisionReceipt,
  DecisionRequest,
  DecisionResult,
  DecisionState,
  DecisionSuccess,
  DecisionTransport,
  JevDecisionClientConfig,
  NoulAnswer,
  NoulQuestion,
  ScoreAnswer,
  ScoreQuestion,
} from "./decision-client.js";

// Capability routing primitive — deterministic by default, Jev decisions
// opt-in. Standalone: not wired into the engine, no network on import.
export { CapabilityRouter, ROUTING_LIMITS } from "./routing/capability-router.js";
export type {
  CapabilityCandidate,
  CapabilityRouterConfig,
  RoutingClarify,
  RoutingLocalReasonCode,
  RoutingNoTools,
  RoutingOptions,
  RoutingOutcome,
  RoutingProvider,
  RoutingReasonCode,
  RoutingRequest,
  RoutingSelected,
  RoutingUnavailable,
  RoutingUnsupported,
} from "./routing/capability-router.js";

// Opt-in skill routing settings and telemetry. Types only: the routing
// functions stay internal to the router, which owns when they run.
export type {
  ResolvedSkillRoutingSettings,
  SkillRoutingConfig,
  SkillRoutingMeta,
  SkillRoutingProvider,
  SkillRoutingStatus,
} from "./types.js";

// Operator Daemon (autonomous tick loop)
export { createOperatorDaemon } from "./operator-daemon.js";
export type {
  OperatorDaemon,
  OperatorDaemonConfig,
  TickEvent,
  TickStatus,
} from "./operator-daemon.js";

// ---------------------------------------------------------------------------
// Markdown terminal renderer
// ---------------------------------------------------------------------------

function renderMarkdown(text: string): string {
  // Pre-process: strip HTML tags that may appear in LLM responses
  let cleaned = text.replace(/<br\s*\/?>/gi, "\n");
  cleaned = cleaned.replace(/<\/?[a-z][^>]*>/gi, "");

  const rendered = formatResponse(cleaned, "cli").text;

  // Collapse excessive blank lines; trim trailing whitespace
  return rendered.replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
}

// ---------------------------------------------------------------------------
// Update check (chat startup)
// ---------------------------------------------------------------------------

function parseVersion(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/, "").split("-")[0];
  const parts = cleaned.split(".");
  if (parts.length < 1 || parts.length > 3) return null;
  const nums: number[] = [];
  for (let i = 0; i < 3; i++) {
    const raw = parts[i] ?? "0";
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2]];
}

function isVersionNewer(latest: string, current: string): boolean {
  const l = parseVersion(latest);
  const c = parseVersion(current);
  if (!l || !c) return false;
  for (let i = 0; i < 3; i++) {
    if (l[i] > c[i]) return true;
    if (l[i] < c[i]) return false;
  }
  return false;
}

async function getCurrentCliVersion(): Promise<string | undefined> {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const raw = await readFile(pkgPath, "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version;
  } catch {
    return undefined;
  }
}

async function getLatestCliVersion(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "npm",
      ["view", "sportsclaw-engine-core", "version", "--json"],
      {
        encoding: "utf-8",
        timeout: 5_000,
      },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const out = (stdout ?? "").trim();
        if (!out) {
          resolve(undefined);
          return;
        }
        try {
          const parsed = JSON.parse(out);
          resolve(typeof parsed === "string" ? parsed : undefined);
        } catch {
          resolve(out.replace(/^"|"$/g, ""));
        }
      }
    );
  });
}

async function upgradeCliToLatest(): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      "npm",
      ["install", "-g", "sportsclaw-engine-core@latest"],
      {
        encoding: "utf-8",
        timeout: 180_000,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            error: (stderr || stdout || error.message).trim(),
          });
          return;
        }
        resolve({ ok: true });
      }
    );
  });
}

async function maybePromptForCliUpgrade(): Promise<void> {
  const [currentVersion, latestVersion] = await Promise.all([
    getCurrentCliVersion(),
    getLatestCliVersion(),
  ]);

  if (!currentVersion || !latestVersion) return;
  if (!isVersionNewer(latestVersion, currentVersion)) return;

  const confirmUpgrade = await p.confirm({
    message: `Update available: ${currentVersion} → ${latestVersion}. Upgrade now?`,
    initialValue: true,
  });

  if (p.isCancel(confirmUpgrade) || !confirmUpgrade) return;

  const s = p.spinner();
  s.start(`Upgrading sportsclaw to ${latestVersion}...`);
  const result = await upgradeCliToLatest();
  if (result.ok) {
    s.stop(`Upgrade complete. Restart chat to use v${latestVersion}.`);
    return;
  }
  s.stop("Upgrade failed.");
  console.log("Run manually: npm install -g sportsclaw-engine-core@latest");
  if (result.error) {
    console.error(result.error);
  }
}

// ---------------------------------------------------------------------------
// sports-skills update check (chat startup)
// ---------------------------------------------------------------------------

async function getInstalledSkillsVersion(pythonPath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-m", "sports_skills", "catalog"],
      { encoding: "utf-8", timeout: 10_000 },
      (error, stdout) => {
        if (error) { resolve(undefined); return; }
        try {
          const data = JSON.parse((stdout ?? "").trim());
          resolve(data.version ?? undefined);
        } catch { resolve(undefined); }
      }
    );
  });
}

async function getLatestSkillsVersion(): Promise<string | undefined> {
  try {
    const res = await fetch("https://pypi.org/pypi/sports-skills/json", {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { info?: { version?: string } };
    return data.info?.version ?? undefined;
  } catch {
    return undefined;
  }
}

async function upgradeSkillsPackage(pythonPath: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-m", "pip", "install", "--upgrade", "sports-skills"],
      { encoding: "utf-8", timeout: 120_000 },
      (error, _stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: (stderr || error.message).trim() });
        } else {
          resolve({ ok: true });
        }
      }
    );
  });
}

async function maybePromptForSkillsUpgrade(pythonPath: string): Promise<void> {
  const [currentVersion, latestVersion] = await Promise.all([
    getInstalledSkillsVersion(pythonPath),
    getLatestSkillsVersion(),
  ]);

  if (!currentVersion || !latestVersion) return;
  if (!isVersionNewer(latestVersion, currentVersion)) return;

  const confirmUpgrade = await p.confirm({
    message: `sports-skills update: ${currentVersion} → ${latestVersion}. Upgrade now?`,
    initialValue: true,
  });

  if (p.isCancel(confirmUpgrade) || !confirmUpgrade) return;

  const s = p.spinner();
  s.start(`Upgrading sports-skills to ${latestVersion}...`);
  const result = await upgradeSkillsPackage(pythonPath);
  if (result.ok) {
    s.stop(`sports-skills upgraded to v${latestVersion}.`);
    return;
  }
  s.stop("Upgrade failed.");
  console.log(`Run manually: ${pythonPath} -m pip install --upgrade sports-skills`);
  if (result.error) {
    console.error(result.error);
  }
}

// ---------------------------------------------------------------------------
// Tool progress tracker for spinner display
// ---------------------------------------------------------------------------

interface ToolState {
  label: string;
  skillName?: string;
  status: "running" | "done" | "failed";
  durationMs?: number;
}

type TrackerPhase = "thinking" | "tools" | "synthesizing";
type SpinnerLike = { message(msg?: string): void };

/** Format a tool name for display: strip the skill prefix for brevity */
function toolLabel(toolName: string, skillName?: string): string {
  if (skillName) {
    // e.g. "football_get_team_schedule" → "get_team_schedule" when skill is "football"
    const prefix = skillName.replace(/-/g, "_") + "_";
    if (toolName.startsWith(prefix)) {
      return toolName.slice(prefix.length);
    }
  }
  return toolName;
}

function formatElapsed(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalSeconds = Math.floor(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${(safeMs / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error) {
    const name = error.name.toLowerCase();
    const msg = error.message.toLowerCase();
    return (
      name.includes("abort") ||
      name.includes("cancel") ||
      msg.includes("abort") ||
      msg.includes("cancel")
    );
  }
  return String(error).toLowerCase().includes("abort");
}

function setupEscCancellation(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const abortController = new AbortController();
  const stdin = process.stdin;
  let cancelled = false;
  const canRawMode = stdin.isTTY && typeof stdin.setRawMode === "function";
  const wasRaw = canRawMode ? Boolean(stdin.isRaw) : false;
  let listening = false;
  let savedStdinListeners: Function[] = [];

  const onData = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    // Treat only a lone ESC byte as cancellation. Ignore arrow keys/paste sequences.
    if (buf.length !== 1 || buf[0] !== 0x1b || cancelled) return;
    cancelled = true;
    abortController.abort();
  };

  if (enabled && stdin.isTTY) {
    // Save and remove ALL existing data listeners (readline's keypress
    // parser, etc.) BEFORE adding ours.  This prevents any re-echo of
    // buffered input when the stream is later resumed in activate().
    const existing = stdin.listeners('data');
    savedStdinListeners = [...existing] as Function[];
    for (const l of savedStdinListeners) {
      stdin.removeListener('data', l as (...args: any[]) => void);
    }

    stdin.on("data", onData);
    listening = true;
    if (canRawMode && !wasRaw) {
      stdin.setRawMode(true);
    }
    // NOTE: We do NOT call stdin.resume() here. The caller must call
    // activate() after the spinner has started so that any terminal
    // re-echo of the last readline input is overwritten by the spinner
    // line instead of appearing as a visible duplicate.
  }

  return {
    abortSignal: abortController.signal,
    showCancelHint: listening,
    wasCancelled: () => cancelled || abortController.signal.aborted,
    /** Start listening for ESC. Call this AFTER the spinner is active. */
    activate: () => {
      if (listening) {
        stdin.resume();
      }
    },
    cleanup: () => {
      if (listening) {
        stdin.off("data", onData);
        // Pause stdin before restoring listeners so no buffered data
        // reaches readline when they are re-added.
        stdin.pause();
        for (const l of savedStdinListeners) {
          stdin.on('data', l as (...args: any[]) => void);
        }
        savedStdinListeners = [];
        if (canRawMode && !wasRaw && stdin.isRaw) {
          stdin.setRawMode(false);
        }
      }
    },
  };
}

function createToolTracker(
  spinner: SpinnerLike,
  options?: { showCancelHint?: boolean }
) {
  const tools = new Map<string, ToolState>();
  const startedAt = Date.now();
  let phase: TrackerPhase = "thinking";
  let phaseLabel = "Thinking";
  let ticker: ReturnType<typeof setInterval> | undefined;
  const showCancelHint = options?.showCancelHint ?? false;

  // @clack spinner renders: `${frame}  ${message}` (icon + 2 spaces)
  // Subsequent lines in a multi-line message need 3 chars to align.
  const PAD = "   ";

  function formatMultiline(lines: string[]): string {
    if (lines.length === 0) return "";
    return lines
      .map((line, idx) => (idx === 0 ? line : `${PAD}${line}`))
      .join("\n");
  }

  function formatLine(t: ToolState): string {
    const skill = t.skillName ? `sports-skills/${t.skillName}` : "agent";
    if (t.status === "running") {
      return `${pc.dim("\u25CB")} ${skill}: ${t.label}`;
    }
    const sec = t.durationMs != null ? ` ${(t.durationMs / 1000).toFixed(1)}s` : "";
    const icon = t.status === "done" ? pc.green("\u2713") : pc.red("\u2717");
    return `${icon} ${skill}: ${t.label}${sec}`;
  }

  function headerLine(): string {
    const cancelHint = showCancelHint ? " · Press Esc to cancel" : "";
    return pc.dim(`Elapsed ${formatElapsed(Date.now() - startedAt)}${cancelHint}`);
  }

  function render() {
    const entries = Array.from(tools.values());
    const done = entries.filter(t => t.status !== "running");
    const running = entries.filter(t => t.status === "running");

    const bodyLines: string[] = [];
    if (entries.length === 0) {
      bodyLines.push(
        phase === "synthesizing" ? pc.dim("Synthesizing") : pc.dim(phaseLabel)
      );
    } else {
      const all = [...done, ...running];
      for (let i = 0; i < all.length; i++) {
        bodyLines.push(formatLine(all[i]));
      }
      if (phase === "synthesizing") {
        bodyLines.push(pc.dim("Synthesizing"));
      }
    }

    spinner.message(formatMultiline([headerLine(), ...bodyLines]));
  }

  function stopTicker() {
    if (ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  }

  function start() {
    render();
    ticker = setInterval(render, 100);
  }

  function buildFinalLines(prefix: string): string {
    stopTicker();
    const entries = Array.from(tools.values());
    const lines = [`${prefix} (${formatElapsed(Date.now() - startedAt)}).`];
    if (entries.length === 0) return formatMultiline(lines);

    for (let i = 0; i < entries.length; i++) {
      const t = entries[i];
      const sec = t.durationMs != null ? ` ${(t.durationMs / 1000).toFixed(1)}s` : "";
      const icon = t.status === "done" ? pc.green("\u2713") : t.status === "failed" ? pc.red("\u2717") : "\u2026";
      const skill = t.skillName ? `sports-skills/${t.skillName}` : "agent";
      lines.push(`${icon} ${skill}: ${t.label}${sec}`);
    }
    return formatMultiline(lines);
  }

  const handler = (event: ToolProgressEvent) => {
    switch (event.type) {
      case "phase":
        phaseLabel = event.label;
        render();
        break;
      case "tool_start":
        phase = "tools";
        tools.set(event.toolCallId, {
          label: toolLabel(event.toolName, event.skillName),
          skillName: event.skillName,
          status: "running",
        });
        render();
        break;
      case "tool_finish":
        tools.set(event.toolCallId, {
          label: toolLabel(event.toolName, event.skillName),
          skillName: event.skillName,
          status: event.success ? "done" : "failed",
          durationMs: event.durationMs,
        });
        render();
        break;
      case "synthesizing":
        phase = "synthesizing";
        render();
        break;
    }
  };

  return {
    start,
    stop: stopTicker,
    handler,
    doneSummary: () => buildFinalLines("Done"),
    errorSummary: () => buildFinalLines("Failed"),
    cancelledSummary: () => buildFinalLines("Cancelled"),
  };
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw add <sport>`
// ---------------------------------------------------------------------------

async function cmdAdd(args: string[], _opts?: { fromChat?: boolean }): Promise<void> {
  const sport = args[0];
  if (!sport) {
    console.error("Usage: sportsclaw add <sport>");
    console.error("Example: sportsclaw add nfl");
    process.exit(1);
  }

  const { pythonPath } = resolveConfig();
  console.log(`Fetching schema for "${sport}"...`);

  try {
    const schema = await fetchSportSchema(sport, { pythonPath });
    saveSchema(schema);
    console.log(`Successfully added "${sport}" (${schema.tools.length} tools):`);
    for (const tool of schema.tools) {
      console.log(`  - ${tool.name}: ${tool.description.slice(0, 80)}`);
    }
    console.log(`\nSchema saved to ${getSchemaDir()}/${sport}.json`);
    console.log("The agent will now use these tools automatically.");
  } catch (error: unknown) {
    if (error instanceof Error) {
      console.error(error.message);
    } else {
      console.error("Failed to add sport schema:", error);
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw remove <sport>`
// ---------------------------------------------------------------------------

function cmdRemove(args: string[], _opts?: { fromChat?: boolean }): void {
  const sport = args[0];
  if (!sport) {
    console.error("Usage: sportsclaw remove <sport>");
    process.exit(1);
  }

  if (removeSchema(sport)) {
    console.log(`Removed schema for "${sport}".`);
  } else {
    console.error(`No schema found for "${sport}".`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw list`
// ---------------------------------------------------------------------------

function cmdList(args: string[] = [], _opts?: { fromChat?: boolean }): void {
  const schemas = [...loadAllSchemas({ installed: true })].sort((a, b) => a.sport.localeCompare(b.sport));
  const summary = summarizeInstalledSchemas(schemas);

  if (args.includes("--json")) {
    console.log(
      JSON.stringify(
        {
          schemaDir: getSchemaDir(),
          defaultSports: summary.defaultSports,
          optionalSports: summary.optionalSports,
          defaultSupport: summary.defaultSupport,
          optionalSupport: summary.optionalSupport,
          unknown: summary.unknown,
          totals: {
            sports: summary.totalSports,
            support: summary.totalSupport,
            schemas: summary.totalSchemas,
            tools: summary.totalTools,
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (summary.totalSchemas === 0) {
    console.log("No sport schemas or support modules installed.");
    console.log('Add one with: sportsclaw add <sport>');
    return;
  }

  const group = (label: string, names: string[]) => {
    if (names.length === 0) return;
    console.log(`  ${label} (${names.length})`);
    console.log(`    ${names.join(", ")}`);
  };

  console.log(
    `Installed schemas (${summary.totalSchemas}) — ${summary.totalTools} tools`
  );
  if (summary.totalSports > 0) {
    console.log(`\nSports (${summary.totalSports})`);
    group("Default", summary.defaultSports);
    group("Optional", summary.optionalSports);
  }
  if (summary.totalSupport > 0) {
    console.log(`\nSupport modules (${summary.totalSupport})`);
    group("Default", summary.defaultSupport);
    group("Optional", summary.optionalSupport);
  }
  if (summary.unknown.length > 0) {
    console.log(`\nUnknown (${summary.unknown.length})`);
    console.log(`    ${summary.unknown.join(", ")}`);
  }
  console.log(`\nSchema directory: ${getSchemaDir()}`);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw doctor` — diagnose and fix common issues
// ---------------------------------------------------------------------------

async function cmdDoctor(_opts?: { fromChat?: boolean }): Promise<void> {
  const { pythonPath, provider, model, apiKey } = resolveConfig();
  let allGood = true;

  console.log(pc.bold("sportsclaw doctor\n"));

  // 1. Node.js version
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0], 10);
  if (nodeMajor >= 18) {
    console.log(pc.green("  ✓") + ` Node.js ${nodeVersion}`);
  } else {
    console.log(pc.red("  ✗") + ` Node.js ${nodeVersion} — v18+ required`);
    allGood = false;
  }

  // 2. Python reachable + version check
  const pyCheck = checkPythonVersion(pythonPath);
  let pythonOk = false;
  if (pyCheck.ok) {
    console.log(pc.green("  ✓") + ` Python ${pyCheck.version} (${pythonPath})`);
    pythonOk = true;
  } else if (pyCheck.version) {
    console.log(
      pc.red("  ✗") +
      ` Python ${pyCheck.version} (${pythonPath}) — v${MIN_PYTHON_VERSION.major}.${MIN_PYTHON_VERSION.minor}+ required`
    );
    console.log(`    Upgrade Python or run: sportsclaw config`);
    allGood = false;
  } else {
    console.log(pc.red("  ✗") + ` Python not found at ${pythonPath}`);
    console.log(`    Set PYTHON_PATH or run: sportsclaw config`);
    allGood = false;
  }

  // 3. sports-skills installed + version (skip if Python too old or missing)
  if (pythonOk) {
    const runtime = await probeRuntimeProvenance(pythonPath, PKG_VERSION);
    const ssVersion = runtime.sportsSkillsVersion ?? "";
    if (runtime.probe.ok && ssVersion) {
      console.log(pc.green("  ✓") + ` sports-skills ${ssVersion}`);
    } else {
      console.log(pc.red("  ✗") + " sports-skills not installed");
      console.log(`    Fix: ${buildSportsSkillsRepairCommand(pythonPath)}`);
      allGood = false;
    }

    // 4. F1 module (optional but checked)
    if (ssVersion) {
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(
            pythonPath,
            ["-c", "from sports_skills import f1"],
            { timeout: 10_000, env: buildSubprocessEnv() },
            (err) => (err ? reject(err) : resolve())
          );
        });
        console.log(pc.green("  ✓") + " F1 support (fastf1)");
      } catch {
        console.log(pc.yellow("  ⚠") + " F1 support unavailable (fastf1 not installed)");
        console.log(`    Optional: ${pythonPath} -m pip install 'sports-skills[f1]'`);
      }
    }
  }

  // 5. Auth (API key OR Claude Code OAuth, for Anthropic)
  if (provider === "anthropic") {
    const anthroAuth = resolveAnthropicAuth();
    if (anthroAuth?.kind === "oauth_claude_code") {
      const minLeft = Math.max(0, Math.floor((anthroAuth.tokens.expiresAt - Date.now()) / 60_000));
      const sub = anthroAuth.tokens.subscriptionType ? ` ${anthroAuth.tokens.subscriptionType}` : "";
      console.log(pc.green("  ✓") + ` Anthropic auth: OAuth (Claude Code${sub}, expires in ${minLeft} min)`);
    } else if (anthroAuth?.kind === "api_key") {
      const src = anthroAuth.source === "env" ? "env" : "keychain";
      console.log(pc.green("  ✓") + ` Anthropic API key configured (source: ${src})`);
    } else {
      console.log(pc.red("  ✗") + ` No Anthropic credentials`);
      console.log(`    Set ANTHROPIC_API_KEY, run ${pc.cyan("sportsclaw config")}, or ${pc.cyan("sportsclaw login claude")}`);
      allGood = false;
    }
  } else if (provider === "azure-foundry") {
    const authMode = (process.env.AZURE_FOUNDRY_AUTH_MODE || "api_key").trim() || "api_key";
    const baseUrl = process.env.AZURE_FOUNDRY_BASE_URL;
    if (!baseUrl) {
      console.log(pc.red("  ✗") + " AZURE_FOUNDRY_BASE_URL is not set");
      console.log(`    Set it or run: ${pc.cyan("sportsclaw config")}`);
      allGood = false;
    } else if (authMode === "entra_id") {
      console.log(pc.green("  ✓") + " Azure Foundry auth: Entra ID (DefaultAzureCredential), base URL configured");
    } else if (apiKey) {
      console.log(pc.green("  ✓") + " Azure Foundry API key configured, base URL configured");
    } else {
      console.log(pc.red("  ✗") + " No Azure Foundry credentials (auth mode: api_key)");
      console.log(`    Set AZURE_FOUNDRY_API_KEY or run: ${pc.cyan("sportsclaw config")}`);
      allGood = false;
    }
  } else if (provider === "google" && isGoogleVertexMode()) {
    const project = process.env.GOOGLE_VERTEX_PROJECT?.trim();
    if (project) {
      const location = process.env.GOOGLE_VERTEX_LOCATION?.trim() || "global";
      console.log(pc.green("  ✓") + ` Google auth: Vertex AI (Application Default Credentials), project ${project}, location ${location}`);
    } else {
      console.log(pc.red("  ✗") + " GOOGLE_AUTH_MODE=vertex but GOOGLE_VERTEX_PROJECT is not set");
      allGood = false;
    }
  } else if (apiKey) {
    console.log(pc.green("  ✓") + ` ${provider} API key configured`);
  } else {
    console.log(pc.red("  ✗") + ` No API key for ${provider}`);
    console.log(`    Set the env var or run: sportsclaw config`);
    allGood = false;
  }

  // 6. Model
  if (model) {
    console.log(pc.green("  ✓") + ` Model: ${model}`);
  }

  // 7. Schemas installed
  const schemaSummary = summarizeInstalledSchemas(loadAllSchemas({ installed: true }));
  if (schemaSummary.totalSchemas > 0) {
    console.log(
      pc.green("  ✓") +
        ` ${schemaSummary.totalSchemas} schemas (${schemaSummary.totalSports} sports, ` +
        `${schemaSummary.totalSupport} support modules)`
    );
  } else {
    console.log(pc.yellow("  ⚠") + " No schemas or support modules installed");
    console.log("    Fix: sportsclaw init --all");
    allGood = false;
  }

  // 8. Schema directory location
  if (schemaSummary.totalSchemas > 0) {
    console.log(pc.green("  ✓") + ` Schema dir: ${getSchemaDir()}`);
  }

  // 8b. Machina premium (optional) — connected pods + machina-cli presence
  const mcpServers = loadMcpConfigs();
  const machinaPods = Object.entries(mcpServers).filter(([, c]) => c.provider === "machina");
  let machinaCli = false;
  try {
    execFileSync("machina", ["version"], { stdio: "ignore", timeout: 5_000 });
    machinaCli = true;
  } catch (e) {
    // ENOENT = not installed; EACCES/EPERM = present but not runnable. Any other
    // error (non-zero exit, timeout) still means the binary is present.
    const code = (e as { code?: string }).code;
    machinaCli = code !== "ENOENT" && code !== "EACCES" && code !== "EPERM";
  }
  if (machinaPods.length > 0) {
    console.log(
      pc.green("  ✓") +
        ` Machina premium: ${machinaPods.length} pod(s) connected (${machinaPods.map(([n]) => n).join(", ")})`,
    );
  } else if (machinaCli) {
    console.log(
      pc.dim("  •") + ` Machina premium: machina-cli installed — connect with ${pc.cyan("sportsclaw machina connect")}`,
    );
  } else {
    console.log(
      pc.dim("  •") +
        ` Machina premium (optional): ${pc.cyan("pip install machina-cli")} then ${pc.cyan("sportsclaw machina connect")}`,
    );
  }

  // 9. Config drift across env, ~/.sportsclaw/.env, and config.json
  const driftIssues = detectConfigDrift();
  if (driftIssues.length === 0) {
    console.log(pc.green("  ✓") + " Config sources consistent (env / .env / config.json)");
  } else {
    console.log(pc.yellow("  ⚠") + ` Config drift across env / .env / config.json:`);
    for (const issue of driftIssues) {
      console.log(`    ${issue}`);
    }
    console.log(`    Fix: ${pc.cyan("sportsclaw channels")} (rewrites .env to match config.json)`);
    allGood = false;
  }

  // Summary
  console.log("");
  if (allGood) {
    console.log(pc.green("All checks passed."));
  } else {
    console.log(pc.yellow("Some issues found — see suggestions above."));
  }
}

// ---------------------------------------------------------------------------
// Config drift detection — compares env / ~/.sportsclaw/.env / config.json
// for known keys and reports which one wins at runtime.
// ---------------------------------------------------------------------------

/**
 * True if the current config has a usable Anthropic credential (API key OR
 * Claude Code OAuth). Other providers still need an API key — only Anthropic
 * has the OAuth opt-in today.
 */
function missingAuthMessage(resolved: ReturnType<typeof resolveConfig>): string {
  if (resolved.provider === "openai-compatible") {
    return "provider openai-compatible needs OPENAI_COMPATIBLE_BASE_URL (e.g. http://localhost:8000/v1); OPENAI_COMPATIBLE_API_KEY is optional.";
  }
  if (resolved.provider === "google" && isGoogleVertexMode()) {
    return "GOOGLE_AUTH_MODE=vertex needs GOOGLE_VERTEX_PROJECT (GOOGLE_VERTEX_LOCATION defaults to global).";
  }
  return "No credentials configured. Run `sportsclaw config` or `sportsclaw login claude` first.";
}

/** GOOGLE_AUTH_MODE=vertex: provider google runs on Vertex AI with Application Default Credentials, no API key. */
function isGoogleVertexMode(): boolean {
  return (process.env.GOOGLE_AUTH_MODE || "").trim() === "vertex";
}

function hasUsableAuth(resolved: ReturnType<typeof resolveConfig>): boolean {
  if (resolved.provider === "google" && isGoogleVertexMode()) return Boolean(process.env.GOOGLE_VERTEX_PROJECT?.trim());
  if (resolved.apiKey) return true;
  // Local compatible servers (vLLM, Ollama, ...) often need no key: the base URL is the credential.
  if (resolved.provider === "openai-compatible") return Boolean(process.env.OPENAI_COMPATIBLE_BASE_URL?.trim());
  if (resolved.provider === "azure-foundry") {
    const authMode = (process.env.AZURE_FOUNDRY_AUTH_MODE || "api_key").trim() || "api_key";
    return authMode === "entra_id" && Boolean(process.env.AZURE_FOUNDRY_BASE_URL);
  }
  if (resolved.provider !== "anthropic") return false;
  const auth = resolveAnthropicAuth();
  return auth?.kind === "oauth_claude_code";
}

function detectConfigDrift(): string[] {
  const file = loadConfig();
  const dotenv = parseEnvFile(ENV_PATH);
  const issues: string[] = [];

  // Saved values per key, derived from config.json
  const savedFor = (key: string): string | undefined => {
    switch (key) {
      case "TELEGRAM_BOT_TOKEN":
        return file.chatIntegrations?.telegram?.botToken;
      case "DISCORD_BOT_TOKEN":
        return file.chatIntegrations?.discord?.botToken;
      case "ANTHROPIC_API_KEY":
      case "OPENAI_API_KEY":
      case "GOOGLE_GENERATIVE_AI_API_KEY":
      case "AZURE_FOUNDRY_API_KEY":
        // Only meaningful when this is the active provider's env var
        return file.provider && PROVIDER_ENV[file.provider] === key
          ? file.apiKey
          : undefined;
      default:
        return undefined;
    }
  };

  const KEYS = [
    "TELEGRAM_BOT_TOKEN",
    "DISCORD_BOT_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "AZURE_FOUNDRY_API_KEY",
  ];

  // process.env at this point already has .env loaded (cmdDoctor runs after
  // applyConfigToEnv earlier in main()). To distinguish a real shell-level
  // value from a value applyConfigToEnv copied in, compare against the .env
  // file contents.
  const looksFromShell = (key: string): boolean => {
    const proc = process.env[key];
    if (!proc) return false;
    return proc !== dotenv[key];
  };

  for (const key of KEYS) {
    const saved = savedFor(key);
    const inDotenv = dotenv[key];
    const inProc = process.env[key];

    // Nothing configured anywhere → not interesting
    if (!saved && !inDotenv && !inProc) continue;

    const distinct = new Set(
      [saved, inDotenv, looksFromShell(key) ? inProc : undefined].filter(
        (v): v is string => Boolean(v)
      )
    );
    if (distinct.size <= 1) continue; // all matching values

    // Never render any part of a credential — only whether each source holds
    // one. The drift itself is already established by the distinct-value check.
    const state = (v: string | undefined) =>
      v ? "configured" : pc.dim("(unset)");

    const winner = looksFromShell(key)
      ? "shell env"
      : inDotenv
        ? "~/.sportsclaw/.env"
        : "config.json";

    issues.push(
      `${pc.bold(key)}: env=${state(looksFromShell(key) ? inProc : undefined)} ` +
      `.env=${state(inDotenv)} config.json=${state(saved)} → ${pc.yellow(winner)} wins`
    );
  }

  return issues;
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw health` — check setup, MCP connection, and pipeline health
// ---------------------------------------------------------------------------

async function cmdHealth(args: string[]): Promise<void> {
  const jsonMode = args.includes("--json");
  const localMode = args.includes("--local");
  const { pythonPath, provider, model, apiKey } = resolveConfig();
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Check Node version
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0], 10);
  if (nodeMajor < 18) {
    errors.push(`Node.js version ${nodeVersion} is below required v18.`);
  }

  // 2. Check Python path and sports-skills
  const pyCheck = checkPythonVersion(pythonPath);
  if (!pyCheck.ok) {
    warnings.push(`Python not fully configured or outdated (path: ${pythonPath}).`);
  }

  // 3. Check API configuration
  if (provider === "azure-foundry") {
    const authMode = (process.env.AZURE_FOUNDRY_AUTH_MODE || "api_key").trim() || "api_key";
    if (!process.env.AZURE_FOUNDRY_BASE_URL) {
      errors.push(`AZURE_FOUNDRY_BASE_URL is not configured for provider "${provider}".`);
    }
    if (authMode !== "entra_id" && !apiKey) {
      errors.push(`API key for provider "${provider}" is not configured.`);
    }
  } else if (provider === "google" && isGoogleVertexMode()) {
    if (!process.env.GOOGLE_VERTEX_PROJECT?.trim()) {
      errors.push("GOOGLE_VERTEX_PROJECT is not configured (GOOGLE_AUTH_MODE=vertex).");
    }
  } else if (!apiKey) {
    errors.push(`API key for provider "${provider}" is not configured.`);
  }

  // 4. Check MCP Server statuses
  let mcpDetails: Array<{ name: string; connected: boolean; url: string; failures: number; toolsDiscovered: number }> = [];

  if (!localMode) {
    const mcpManager = new McpManager(false, false);
    try {
      await mcpManager.connectAll();
      mcpDetails = mcpManager.getHealthDetails();
    } catch (err) {
      errors.push("Failed to verify MCP server connectivity: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      try {
        await mcpManager.disconnectAll();
      } catch {
        // ignore
      }
    }
  }

  const runtime = await probeRuntimeProvenance(pythonPath, PKG_VERSION);
  if (!runtime.probe.ok) {
    warnings.push(`Runtime provenance probe failed: ${runtime.probe.error ?? "unknown error"}.`);
  }

  // Determine overall status
  let status: "healthy" | "degraded" | "down" = "healthy";
  const failedMcps = mcpDetails.filter((m) => !m.connected);

  if (errors.length > 0 || (failedMcps.length === mcpDetails.length && mcpDetails.length > 0)) {
    status = "down";
  } else if (warnings.length > 0 || failedMcps.length > 0) {
    status = "degraded";
  }

  const schemaSummary = summarizeInstalledSchemas(loadAllSchemas({ installed: true }));
  const schemasCount = schemaSummary.totalSchemas;

  if (jsonMode) {
    const payload = {
      timestamp: new Date().toISOString(),
      status,
      version: PKG_VERSION,
      config: {
        provider,
        model: model || null,
        pythonPath,
        apiKeyConfigured: !!apiKey,
        ...(provider === "azure-foundry"
          ? {
              azureFoundryBaseUrlConfigured: !!process.env.AZURE_FOUNDRY_BASE_URL,
              azureFoundryAuthMode: process.env.AZURE_FOUNDRY_AUTH_MODE || "api_key",
            }
          : {}),
      },
      mcp: mcpDetails,
      ...(localMode ? { mcpSkipped: { reason: "MCP connectivity was not checked in local mode." } } : {}),
      runtime,
      schemasInstalled: schemasCount,
      sportsInstalled: schemaSummary.totalSports,
      supportModulesInstalled: schemaSummary.totalSupport,
      schemaCatalog: {
        defaultSports: schemaSummary.defaultSports,
        optionalSports: schemaSummary.optionalSports,
        defaultSupport: schemaSummary.defaultSupport,
        optionalSupport: schemaSummary.optionalSupport,
        unknown: schemaSummary.unknown,
      },
      errors,
      warnings,
    };
    console.log(JSON.stringify(payload, null, 2));
    process.exit(status === "down" ? 1 : 0);
  }

  // Human-readable terminal output
  console.log(pc.bold("\nsportsclaw health status\n"));
  console.log(`  Overall Status:  ${status === "healthy" ? pc.green(status.toUpperCase()) : status === "degraded" ? pc.yellow(status.toUpperCase()) : pc.red(status.toUpperCase())}`);
  console.log(`  Engine Version:  v${PKG_VERSION}`);
  console.log(`  Provider/Model:  ${provider} (${model || "default"})`);
  console.log(`  Python Runtime: ${runtime.pythonExecutable ?? runtime.pythonPath}`);
  console.log(`  sports-skills:  ${runtime.sportsSkillsVersion ?? "unavailable"}`);
  console.log(
    `  Schemas Installed: ${schemasCount} schemas ` +
      `(${schemaSummary.totalSports} sports, ${schemaSummary.totalSupport} support modules)`
  );
  console.log("");

  console.log(pc.bold("  MCP Connectivity:"));
  if (localMode) {
    console.log("    Not checked (--local).");
  } else if (mcpDetails.length === 0) {
    console.log("    No MCP servers configured.");
  } else {
    for (const mcp of mcpDetails) {
      const stateText = mcp.connected
        ? pc.green(`✓ ONLINE [${mcp.toolsDiscovered} tools]`)
        : pc.red(`✗ OFFLINE`);
      console.log(`    - ${pc.cyan(mcp.name.padEnd(20))} ${stateText} — ${mcp.url}`);
    }
  }
  console.log("");

  if (errors.length > 0) {
    console.log(pc.bold(pc.red("  Errors:")));
    for (const err of errors) {
      console.log(`    - ${pc.red(err)}`);
    }
    console.log("");
  }

  if (warnings.length > 0) {
    console.log(pc.bold(pc.yellow("  Warnings:")));
    for (const warn of warnings) {
      console.log(`    - ${pc.yellow(warn)}`);
    }
    console.log("");
  }

  process.exit(status === "down" ? 1 : 0);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw selftest` — schema smoke tests (Task 3's runner/report,
// wired to the real Python-bridge tool dispatch used by the engine).
// ---------------------------------------------------------------------------

async function cmdSelftest(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const live = args.includes("--live");
  const quick = args.includes("--quick");
  const sportIdx = args.indexOf("--sport");
  const sports = sportIdx >= 0 && args[sportIdx + 1] ? [args[sportIdx + 1]] : undefined;

  const { runSelftest } = await import("./selftest/runner.js");
  const { renderMarkdown } = await import("./selftest/report.js");
  const { classifyFailure } = await import("./failures/classifier.js");
  const { ToolRegistry } = await import("./tools.js");

  let { pythonPath } = resolveConfig();
  const registry = new ToolRegistry();

  // Only need the real Python bridge (venv + sport schemas) when actually
  // executing tool calls; offline runs skip every case before this matters.
  if (live) {
    const venvResult = ensureVenv(pythonPath);
    if (venvResult.ok) pythonPath = venvResult.pythonPath;
    await ensureDefaultSchemas();
    const { loadAllSchemas } = await import("./schema.js");
    for (const schema of loadAllSchemas()) {
      registry.injectSchema(schema);
    }
  }

  const seen = new Set<string>();
  const executor = async (c: { sport: string; toolName: string; args: Record<string, unknown> }) => {
    if (quick) {
      if (seen.has(c.sport)) return { ok: true, skip: true, latencyMs: 0, note: "skipped (quick)" };
      seen.add(c.sport);
    }
    const started = Date.now();
    try {
      const result = await registry.dispatchToolCall(c.toolName, c.args, { pythonPath });
      const latencyMs = Date.now() - started;
      if (result.isError) {
        // result.content is already-classified JSON (handleDynamicTool embeds a
        // `hint` via classifyFailure) — parse it instead of re-classifying the
        // rendered JSON string as if it were raw error text.
        let note = result.content.slice(0, 200);
        try {
          const parsed = JSON.parse(result.content) as { hint?: string };
          if (parsed.hint) note = parsed.hint;
        } catch {
          // not JSON — fall back to the raw (truncated) content above
        }
        return { ok: false, latencyMs, note };
      }
      return { ok: true, latencyMs };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const raw = err instanceof Error ? err.message : String(err);
      const classified = classifyFailure(raw, c.toolName);
      return { ok: false, latencyMs, note: classified.userMessage || raw.slice(0, 200) };
    }
  };

  const report = await runSelftest({ sports, live, version: PKG_VERSION, execute: executor });

  if (json) {
    console.log(JSON.stringify(report.toJSON(), null, 2));
  } else {
    console.log(renderMarkdown(report));
  }
  process.exit(report.failed > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw init`
// ---------------------------------------------------------------------------

async function cmdInit(args: string[], _opts?: { fromChat?: boolean }): Promise<void> {
  const verbose = args.includes("--verbose") || args.includes("-v");
  const all = args.includes("--all") || args.includes("-a");
  const { pythonPath } = resolveConfig();

  if (all) {
    // --all flag: install all 14 without prompting (backward-compatible for scripts)
    console.log(
      `Bootstrapping ${DEFAULT_SKILLS.length} default sport schemas...`
    );

    const count = await bootstrapDefaultSchemas(
      { pythonPath },
      { verbose, force: true }
    );

    console.log(
      `Done. ${count}/${DEFAULT_SKILLS.length} schemas installed in ${getSchemaDir()}`
    );

    if (count < DEFAULT_SKILLS.length) {
      console.log(
        "Some schemas could not be fetched. Ensure sports-skills is up to date:"
      );
      console.log(`  ${buildSportsSkillsRepairCommand(pythonPath)}`);
    }

    // Fail closed: docker/relay/Dockerfile runs `init --all --verbose` unguarded,
    // so a partial/empty bootstrap must exit nonzero instead of shipping an
    // image with a missing schema catalog.
    try {
      assertDefaultBootstrapComplete(count, DEFAULT_SKILLS.length);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  } else {
    // Interactive sport selection
    await runSportSelectionFlow(pythonPath);
  }
}

// ---------------------------------------------------------------------------
// Auto-bootstrap: ensure default schemas are present on first use
// ---------------------------------------------------------------------------

async function ensureDefaultSchemas(): Promise<void> {
  // Bootstrap default agents if missing
  if (needsAgentBootstrap()) {
    const agentCount = bootstrapDefaultAgents();
    if (agentCount > 0) {
      console.error(`[sportsclaw] Bootstrapped ${agentCount} default agent(s).`);
    }
  }

  // Always preflight sports-skills (including F1) even when schemas already exist.
  const { pythonPath } = resolveConfig();
  await ensureSportsSkills({ pythonPath });

  const installed = listSchemas();
  if (installed.length > 0) {
    // Schemas exist — check if sports-skills was upgraded since last cache
    const cachedVersion = getCachedSchemaVersion();
    const installedVersion = getInstalledSportsSkillsVersionCached({ pythonPath });
    if (installedVersion && cachedVersion && installedVersion !== cachedVersion) {
      console.log(
        pc.dim(`[sportsclaw] sports-skills upgraded (${cachedVersion} → ${installedVersion}). Refreshing schemas...`)
      );
      await bootstrapDefaultSchemas({ pythonPath }, { force: true });
      console.log(pc.dim("[sportsclaw] Schemas refreshed."));
    }
    return;
  }

  // First-time user: skip blocking bootstrap — sports load on-demand via install_sport.
  // The engine's self-awareness block tells the LLM about available sports,
  // and install_sport hot-loads them in ~2s when the user first asks.
  console.log(
    pc.dim("[sportsclaw] Sports will be installed on-demand when you ask about them.")
  );
  console.log(
    pc.dim("[sportsclaw] To pre-install all sports at once, run: sportsclaw init --all")
  );
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw listen <platform>`
// ---------------------------------------------------------------------------

async function cmdListen(args: string[]): Promise<void> {
  const platform = args[0]?.toLowerCase();
  if (!platform || !["discord", "telegram"].includes(platform)) {
    console.error("Usage: sportsclaw listen <discord|telegram>");
    process.exit(1);
  }

  let resolved = applyConfigToEnv();
  if (!hasUsableAuth(resolved)) {
    await runConfigFlow();
    resolved = applyConfigToEnv();
  }

  // Ensure managed venv exists
  const venvResult = ensureVenv(resolved.pythonPath);
  if (venvResult.ok && resolved.pythonPath !== venvResult.pythonPath) {
    resolved = { ...resolved, pythonPath: venvResult.pythonPath };
    process.env.PYTHON_PATH = venvResult.pythonPath;
  }

  await ensureDefaultSchemas();

  if (platform === "discord") {
    if (!process.env.DISCORD_BOT_TOKEN) {
      console.error("Error: Discord bot token is not configured.");
      console.error("Set it up with: sportsclaw config");
      console.error("Or set the DISCORD_BOT_TOKEN environment variable.");
      console.error("Get a token at https://discord.com/developers/applications");
      process.exit(1);
    }
    const { startDiscordListener } = await import("./listeners/discord.js");
    await startDiscordListener();
  } else if (platform === "telegram") {
    if (!process.env.TELEGRAM_BOT_TOKEN) {
      console.error("Error: Telegram bot token is not configured.");
      console.error("Set it up with: sportsclaw channels");
      console.error("Or set the TELEGRAM_BOT_TOKEN environment variable.");
      console.error("Or add it to ~/.sportsclaw/.env");
      console.error("Get a token from @BotFather on Telegram.");
      process.exit(1);
    }
    const { startTelegramListener } = await import("./listeners/telegram.js");
    await startTelegramListener();
  }
}

// ---------------------------------------------------------------------------
// Slash-command hotkey interception
// ---------------------------------------------------------------------------

type PromptResult =
  | { type: "input"; value: string; history: string[] }
  | null;

/** All available slash commands with descriptions */
const SLASH_COMMANDS = [
  { cmd: "/clip", desc: "Launch the auto-clipper wizard" },
  { cmd: "/skills", desc: "List and manage installed sports-skills" },
  { cmd: "/channels", desc: "Configure chat integrations (Discord, Telegram)" },
  { cmd: "/stats", desc: "View usage statistics and token consumption" },
  { cmd: "/compact", desc: "Summarize older messages to reclaim token budget" },
  { cmd: "/reset", desc: "Clear conversation history and memory state" },
  { cmd: "/help", desc: "Open the interactive guide" },
];

/**
 * A newline placeholder that is extremely unlikely to appear in real
 * user input.  During a bracketed paste we replace \n with this so
 * readline sees a single long "line".  After readline delivers the
 * value we restore the original newlines.
 */
const PASTE_NL = "\x00\x1F\x00";

/**
 * Transform stream that sits between process.stdin and readline.
 *
 * - Enables bracketed paste mode on the terminal.
 * - Strips the \x1B[200~ (start) and \x1B[201~ (end) escape sequences.
 * - While inside a paste bracket, replaces \r\n and \n with PASTE_NL
 *   so readline never sees a newline and therefore never fires "line"
 *   until the user presses Enter after the paste.
 */
class BracketedPasteTransform extends Transform {
  private pasting = false;
  private buf = "";

  _transform(chunk: Buffer, _encoding: string, cb: TransformCallback): void {
    let str = chunk.toString();

    // Process bracket open/close — they may be split across chunks so
    // we accumulate in this.buf, but in practice terminals send them in
    // one write.
    str = this.buf + str;
    this.buf = "";

    while (str.length > 0) {
      const openIdx = str.indexOf("\x1B[200~");
      const closeIdx = str.indexOf("\x1B[201~");

      if (!this.pasting) {
        if (openIdx === -1) {
          // No paste start — pass through verbatim
          this.push(str);
          str = "";
        } else {
          // Pass text before the bracket, then enter paste mode
          if (openIdx > 0) this.push(str.slice(0, openIdx));
          str = str.slice(openIdx + 6); // skip \x1B[200~
          this.pasting = true;
        }
      } else {
        // Inside a paste
        if (closeIdx === -1) {
          // No close bracket yet — buffer newlines and push rest
          str = str.replace(/\r?\n/g, PASTE_NL);
          this.push(str);
          str = "";
        } else {
          // Close bracket found — replace newlines in the pasted part
          const pasted = str.slice(0, closeIdx).replace(/\r?\n/g, PASTE_NL);
          this.push(pasted);
          str = str.slice(closeIdx + 6); // skip \x1B[201~
          this.pasting = false;
        }
      }
    }

    cb();
  }
}

/**
 * Simple readline-based prompt with slash-command tab completion,
 * a one-line hint when "/" is typed, and **bracketed-paste** support
 * so multi-line pastes (paragraphs, JSON, etc.) arrive as one input.
 */
function promptWithSlashIntercept(
  promptText: string,
  history: string[],
): Promise<PromptResult> {
  return new Promise((resolve) => {
    // Non-TTY fallback (piped input)
    if (!process.stdin.isTTY) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false,
      });
      rl.question(promptText).then((value: string) => {
        rl.close();
        resolve({ type: "input", value, history: [] });
      }).catch(() => {
        rl.close();
        resolve(null);
      });
      return;
    }

    // Tab completer for slash commands
    const completer = (line: string): [string[], string] => {
      if (!line.startsWith("/")) return [[], line];
      const hits = SLASH_COMMANDS
        .map(c => c.cmd)
        .filter(cmd => cmd.startsWith(line));
      return [hits.length ? hits : SLASH_COMMANDS.map(c => c.cmd), line];
    };

    // Pipe stdin through the bracketed-paste transform so readline
    // never sees newlines inside a paste.
    const pasteTransform = new BracketedPasteTransform();
    process.stdin.pipe(pasteTransform);

    // Enable bracketed paste mode on the terminal
    process.stdout.write("\x1B[?2004h");

    const rl = createInterface({
      input: pasteTransform,
      output: process.stdout,
      terminal: true,
      completer,
      history,
    });

    // Show a one-line hint when the user types exactly "/"
    let hintShown = false;
    const onKeypress = () => {
      const line = rl.line;
      if (line === "/" && !hintShown) {
        hintShown = true;
        const hint = SLASH_COMMANDS.map(c => `${c.cmd} ${pc.dim(c.desc)}`).join("  ");
        // Save cursor, move to next line, print hint, restore cursor
        process.stdout.write(`\x1B[s\n\x1B[2K${pc.dim(hint)}\x1B[u`);
      } else if (line !== "/" && hintShown) {
        hintShown = false;
        // Clear the hint line: save cursor, move down, erase line, restore cursor
        process.stdout.write(`\x1B[s\n\x1B[2K\x1B[u`);
      }
    };
    process.stdin.on("keypress", onKeypress);

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.unpipe(pasteTransform);
      pasteTransform.destroy();
      // Disable bracketed paste mode
      process.stdout.write("\x1B[?2004l");
    };

    rl.question(promptText).then((raw: string) => {
      // Snapshot history BEFORE closing readline (close clears internal state)
      const updatedHistory = (rl as unknown as { history: string[] }).history
        ? [...(rl as unknown as { history: string[] }).history]
        : [...history, ...(raw.trim() ? [raw] : [])];

      // Mute stdout during rl.close() to suppress the duplicate echo
      // that readline emits when finishing a line on a piped input.
      const origWrite = process.stdout.write;
      process.stdout.write = (() => true) as typeof process.stdout.write;
      rl.close();
      process.stdout.write = origWrite;
      cleanup();

      // Clear any leftover hint line
      if (hintShown) {
        process.stdout.write(`\x1B[1B\x1B[2K\x1B[1A`);
      }
      // Restore real newlines from the paste placeholder
      const value = raw.replaceAll(PASTE_NL, "\n");

      resolve({ type: "input", value, history: updatedHistory });
    }).catch(() => {
      rl.close();
      cleanup();
      resolve(null);
    });
  });
}

/**
 * Show the interactive slash-command select menu.
 * Returns the selected command string (e.g. "/reset") when the caller
 * needs to handle it, or `true` if the command was fully handled here.
 */
async function handleSlashMenu(): Promise<true | string> {
  const selection = await p.select({
    message: "Select a command:",
    options: [
      { value: "/clip", label: "/clip", hint: "Launch the auto-clipper conversational wizard" },
      { value: "/skills", label: "/skills", hint: "List and manage installed sports-skills" },
      { value: "/channels", label: "/channels", hint: "Configure chat integrations (Discord, Telegram)" },
      { value: "/stats", label: "/stats", hint: "View usage statistics and token consumption" },
      { value: "/compact", label: "/compact", hint: "Summarize older messages to reclaim token budget" },
      { value: "/reset", label: "/reset", hint: "Clear conversation history and memory state" },
      { value: "/help", label: "/help", hint: "Open the interactive guide" },
      { value: "/deploy", label: pc.dim("/deploy (soon)"), hint: pc.dim("Direct deployment of workflows to Machina Cloud") },
      { value: "/live", label: pc.dim("/live (soon)"), hint: pc.dim("Real-time live-streaming monitor mode") },
    ],
  });

  if (p.isCancel(selection)) {
    console.log("");
    return true;
  }

  if (selection === "/deploy" || selection === "/live") {
    console.log(pc.dim("\n  Coming Soon — " + selection + " is on the roadmap.\n"));
    return true;
  }

  // Commands the caller needs to handle (they mutate local state)
  if (selection === "/reset") {
    return "/reset";
  }
  if (selection === "/compact") {
    return "/compact";
  }

  if (selection === "/clip") {
    await cmdClip([], { fromChat: true });
  } else if (selection === "/skills") {
    cmdList([], { fromChat: true });
  } else if (selection === "/channels") {
    await cmdChannels({ fromChat: true });
  } else if (selection === "/stats") {
    cmdAnalytics(["summary"], { fromChat: true });
  } else if (selection === "/help") {
    printHelp();
  }

  return true;
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw chat` — persistent REPL conversation
// ---------------------------------------------------------------------------

async function cmdChat(args: string[]): Promise<void> {
  const verbose = args.includes("--verbose") || args.includes("-v");
  const yoloMode = args.includes("--yolo");
  const userId = "cli-chat";

  // Merge config file + env vars, push into process.env
  let resolved = applyConfigToEnv();

  // No usable credentials → interactive setup
  if (!hasUsableAuth(resolved)) {
    await runConfigFlow();
    resolved = applyConfigToEnv();
  }

  // Ensure managed venv exists (creates on first run)
  const venvResult = ensureVenv(resolved.pythonPath);
  if (venvResult.ok && resolved.pythonPath !== venvResult.pythonPath) {
    resolved = { ...resolved, pythonPath: venvResult.pythonPath };
    process.env.PYTHON_PATH = venvResult.pythonPath;
  }

  await maybePromptForCliUpgrade();
  await maybePromptForSkillsUpgrade(resolved.pythonPath);
  await ensureDefaultSchemas();

  let engine = new sportsclawEngine({
    provider: resolved.provider,
    ...(resolved.model && { model: resolved.model }),
    pythonPath: resolved.pythonPath,
    routingMode: resolved.routingMode,
    routingMaxSkills: resolved.routingMaxSkills,
    routingAllowSpillover: resolved.routingAllowSpillover,
    verbose,
    allowTrading: true,
    yoloMode,
  });

  // Clear screen for a fresh start
  process.stdout.write("\x1B[2J\x1B[H");

  console.log(pc.bold(pc.blue(ASCII_LOGO)));
  p.intro(`sportsclaw chat${yoloMode ? " [YOLO]" : ""} — type 'exit' or 'quit' to leave`);

  // Welcome message — evolves with the relationship
  const selectedWelcomeStorage =
    process.env.SPORTSCLAW_MEMORY_PROVIDER?.toLowerCase() === "hindsight"
      ? createMemoryStorage({ verbose }).storage
      : undefined;
  const memory = new MemoryManager(userId, selectedWelcomeStorage);
  let soulRaw: string;
  if (selectedWelcomeStorage) {
    try {
      soulRaw = await memory.readSoul();
    } catch (err) {
      soulRaw = "";
      if (verbose) {
        console.error(`[sportsclaw] memory read error: ${err instanceof Error ? err.message : err}`);
      }
    }
  } else {
    soulRaw = await memory.readSoul();
  }
  const soul = memory.parseSoulHeader(soulRaw);

  if (soul.exchanges >= 20) {
    console.log("\nWhat's good. Let's get into it.\n");
  } else if (soul.exchanges >= 6) {
    console.log(
      "\nWelcome back. I know what you're into by now — ask me anything " +
      "or just say \"what's new\" and I'll catch you up.\n"
    );
  } else if (soul.exchanges >= 1) {
    console.log(
      "\nGood to see you again. Still getting to know your taste — " +
      "keep talking to me and I'll get sharper.\n"
    );
  } else {
    console.log(
      "\nHey! Ask me anything about sports — scores, standings, news, odds, " +
      "you name it. The more we talk, the more I learn what you care about " +
      "and how you like it delivered.\n"
    );
  }

  const chatHistory: string[] = [];

  // REPL loop — each turn feeds history back through the same engine instance
  while (true) {
    const promptResult = await promptWithSlashIntercept(
      `${pc.dim("You")}  `,
      chatHistory,
    );

    // EOF / Ctrl-C
    if (!promptResult) {
      p.outro("See you.");
      process.exit(0);
    }

    // Normal text input — preserve history across readline instances
    chatHistory.length = 0;
    chatHistory.push(...promptResult.history);

    const prompt = promptResult.value.trim();
    if (!prompt) continue;
    if (prompt === "exit" || prompt === "quit") {
      p.outro("See you.");
      process.exit(0);
    }

    // Fallback: "/" or "sportsclaw /" typed and submitted with Enter
    if (prompt === "sportsclaw /" || prompt === "/") {
      const menuResult = await handleSlashMenu();
      if (menuResult === "/reset") {
        engine.reset();
        await memory.writeContext("");
        await memory.writeThread([]);
        console.log(pc.green("✔ Conversation history and memory cleared."));
      } else if (menuResult === "/compact") {
        const msgCount = engine.messageCount;
        if (msgCount <= 6) {
          console.log(pc.dim(`\n  Nothing to compact (${msgCount} messages in history).\n`));
        } else {
          const s = p.spinner();
          s.start("Compacting conversation history...");
          const compactResult = await engine.compact();
          s.stop(
            pc.green("✔") +
            ` Compacted: ${compactResult.before} → ${compactResult.after} messages ` +
            `(${compactResult.summarized} summarized)`
          );
        }
      }
      continue;
    }

    // Direct slash command shortcuts (without dropdown)
    if (prompt === "/clip") { await cmdClip([], { fromChat: true }); continue; }
    if (prompt === "/skills") { cmdList([], { fromChat: true }); continue; }
    if (prompt === "/channels") { await cmdChannels({ fromChat: true }); continue; }
    if (prompt === "/stats") { cmdAnalytics(["summary"], { fromChat: true }); continue; }
    if (prompt === "/compact") {
      const msgCount = engine.messageCount;
      if (msgCount <= 6) {
        console.log(pc.dim(`\n  Nothing to compact (${msgCount} messages in history).\n`));
      } else {
        const s = p.spinner();
        s.start("Compacting conversation history...");
        const result = await engine.compact();
        s.stop(
          pc.green("✔") +
          ` Compacted: ${result.before} → ${result.after} messages ` +
          `(${result.summarized} summarized)`
        );
      }
      continue;
    }
    if (prompt === "/reset") {
      engine.reset();
      await memory.writeContext("");
      await memory.writeThread([]);
      console.log(pc.green("✔ Conversation history and memory cleared."));
      continue;
    }
    if (prompt === "/help") { printHelp(); continue; }
    if (prompt === "/deploy" || prompt === "/live") {
      console.log(pc.dim("\n  Coming Soon — " + prompt + " is on the roadmap.\n"));
      continue;
    }

    if (prompt === "restart" || prompt === "/restart" || prompt === "/claw restart") {
      console.log(pc.yellow("🔄 Reloading configuration and engine state..."));
      const newConfig = resolveConfig();
      applyConfigToEnv();
      
      engine = new sportsclawEngine({
        provider: newConfig.provider,
        ...(newConfig.model && { model: newConfig.model }),
        pythonPath: newConfig.pythonPath,
        routingMode: newConfig.routingMode,
        routingMaxSkills: newConfig.routingMaxSkills,
        routingAllowSpillover: newConfig.routingAllowSpillover,
        verbose,
        allowTrading: true,
        yoloMode,
      });
      console.log(pc.green("✔ Engine restarted successfully."));
      continue;
    }

    if (verbose) {
      try {
        const result = await engine.run(prompt, { userId });
        console.log(`\n${pc.bold(pc.cyan("sportsclaw"))}\n${renderMarkdown(result)}\n`);
        await saveGeneratedImages(engine);
        await saveGeneratedVideos(engine);
      } catch (error: unknown) {
        if (error instanceof Error) {
          console.error(`Error: ${error.message}`);
        } else {
          console.error("An unknown error occurred:", error);
        }
      }
    } else {
      // In chat REPL, ESC cancellation can cause duplicate user input echoes
      // with readline on some terminals. Keep cancellation disabled here.
      const cancel = setupEscCancellation({ enabled: false });
      const s = p.spinner();
      const tracker = createToolTracker(s, {
        showCancelHint: cancel.showCancelHint,
      });
      s.start("Thinking");
      tracker.start();
      try {
        const result = await engine.run(prompt, {
          userId,
          onProgress: tracker.handler,
          abortSignal: cancel.abortSignal,
        });
        s.stop(tracker.doneSummary());
        console.log(`\n${pc.bold(pc.cyan("sportsclaw"))}\n${renderMarkdown(result)}\n`);
        await saveGeneratedImages(engine);
        await saveGeneratedVideos(engine);
      } catch (error: unknown) {
        if (cancel.wasCancelled() || isAbortError(error)) {
          s.stop(tracker.cancelledSummary());
          console.log("");
          continue;
        }
        s.stop(tracker.errorSummary());
        if (error instanceof Error) {
          console.error(`Error: ${error.message}`);
        } else {
          console.error("An unknown error occurred:", error);
        }
      } finally {
        tracker.stop();
        cancel.cleanup();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Save generated images/videos from the engine to disk and print paths.
// ---------------------------------------------------------------------------

async function saveGeneratedImages(engine: sportsclawEngine): Promise<void> {
  if (engine.generatedImages.length === 0) return;
  for (const img of engine.generatedImages) {
    const filePath = await saveImageToDisk(img.data, img.mimeType);
    console.log(pc.dim(`  Image saved: ${filePath}`));
  }
}

async function saveGeneratedVideos(engine: sportsclawEngine): Promise<void> {
  if (engine.generatedVideos.length === 0) return;
  for (const vid of engine.generatedVideos) {
    const filePath = await saveVideoToDisk(vid.data);
    console.log(pc.dim(`  Video saved: ${filePath}`));
  }
}

// ---------------------------------------------------------------------------
// CLI: default — run a one-shot query
// ---------------------------------------------------------------------------

/**
 * Emit a single NDJSON line to stdout (pipe mode).
 */
function emitNdjson(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(event) + "\n");
}

// Explicit exit can truncate async writes to a pipe, even on failure.
async function exitAfterStdoutDrain(code: number): Promise<never> {
  if (process.stdout.writableNeedDrain) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
  process.exit(code);
}

export function buildOneShotRunOptions(params: {
  historyMode?: RunOptions["historyMode"];
  sessionId?: RunOptions["sessionId"];
  history?: RunOptions["history"];
  userId?: string;
  systemPrompt?: string;
  agentIds: string[];
  delegated: boolean;
  images?: RunOptions["images"];
  onProgress?: RunOptions["onProgress"];
  streamText?: boolean;
  abortSignal?: AbortSignal;
  slip?: RunOptions["slip"];
  onSlipResult?: RunOptions["onSlipResult"];
  artifact?: RunOptions["artifact"];
  onArtifactResult?: RunOptions["onArtifactResult"];
  market?: RunOptions["market"];
  onMarketResult?: RunOptions["onMarketResult"];
  stat?: RunOptions["stat"];
  onStatResult?: RunOptions["onStatResult"];
}): RunOptions {
  return {
    ...(params.historyMode ? { historyMode: params.historyMode } : {}),
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    ...(params.history !== undefined ? { history: params.history } : {}),
    userId: params.userId,
    systemPrompt: params.systemPrompt,
    ...(params.agentIds.length > 0 ? { agentIds: params.agentIds } : {}),
    ...(params.delegated ? { delegationDepth: 1 as const } : {}),
    ...(params.images ? { images: params.images } : {}),
    ...(params.onProgress ? { onProgress: params.onProgress } : {}),
    ...(params.streamText && params.onProgress ? { streamText: true } : {}),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    ...(params.slip !== undefined ? { slip: params.slip } : {}),
    ...(params.onSlipResult ? { onSlipResult: params.onSlipResult } : {}),
    ...(params.artifact !== undefined ? { artifact: params.artifact } : {}),
    ...(params.onArtifactResult ? { onArtifactResult: params.onArtifactResult } : {}),
    ...(params.market !== undefined ? { market: params.market } : {}),
    ...(params.onMarketResult ? { onMarketResult: params.onMarketResult } : {}),
    ...(params.stat !== undefined ? { stat: params.stat } : {}),
    ...(params.onStatResult ? { onStatResult: params.onStatResult } : {}),
  };
}

/** The headless NDJSON result line; typed slip, artifact and market results ride beside the text, never in it. */
export function oneShotResultEvent(
  text: string,
  slip?: SlipTurnResult,
  artifact?: ArtifactTurnResult,
  market?: MarketTurnResult,
  stat?: StatTurnResult,
): { type: "result"; text: string; slip?: SlipTurnResult; artifact?: ArtifactTurnResult; market?: MarketTurnResult; stat?: StatTurnResult } {
  return {
    type: "result",
    text,
    ...(slip !== undefined ? { slip } : {}),
    ...(artifact !== undefined ? { artifact } : {}),
    ...(market !== undefined ? { market } : {}),
    ...(stat !== undefined ? { stat } : {}),
  };
}

export function runOneShotEngine(
  engine: Pick<sportsclawEngine, "run">,
  prompt: string,
  params: Parameters<typeof buildOneShotRunOptions>[0]
): Promise<string> {
  return engine.run(prompt, buildOneShotRunOptions(params));
}

export function takeOneShotUserId(args: string[]): string | undefined {
  const userIdx = args.indexOf("--user");
  if (userIdx < 0) return undefined;
  if (userIdx + 1 >= args.length || args[userIdx + 1].startsWith("--")) {
    throw new Error("--user requires a user id");
  }
  const userId = args[userIdx + 1];
  args.splice(userIdx, 2);
  return userId;
}

/**
 * Per-run limits for one-shot queries: --no-tools offers the model no tools at
 * all (it answers from the prompt alone); --max-turns <n> lowers the step
 * limit, never above the engine default. Removes them from `args`.
 */
export function takeRunLimits(args: string[]): { noTools: boolean; maxTurns?: number } {
  const noTools = args.includes("--no-tools");
  while (args.includes("--no-tools")) args.splice(args.indexOf("--no-tools"), 1);
  const turnsIdx = args.indexOf("--max-turns");
  if (turnsIdx < 0) return { noTools };
  const raw = args[turnsIdx + 1];
  const limit = DEFAULT_CONFIG.maxTurns;
  if (raw === undefined || !/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > limit) {
    throw new Error(`--max-turns must be an integer between 1 and ${limit}`);
  }
  args.splice(turnsIdx, 2);
  if (args.includes("--max-turns")) throw new Error("--max-turns may be given only once");
  return { noTools, maxTurns: Number(raw) };
}

/**
 * Parse --time-zone <IANA zone>: the caller's local zone for this run's date,
 * time and "today". Invalid zones fail before any model call. Removes it from `args`.
 */
export function takeTimeZone(args: string[]): string | undefined {
  const idx = args.indexOf("--time-zone");
  if (idx < 0) return undefined;
  const zone = args[idx + 1];
  if (zone === undefined || zone.startsWith("--") || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(zone)) {
    throw new Error("--time-zone requires an IANA zone such as America/New_York");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new Error(`--time-zone: unknown zone ${zone}`);
  }
  args.splice(idx, 2);
  if (args.includes("--time-zone")) throw new Error("--time-zone may be given only once");
  return zone;
}

/** Parse --session-id <id>: an opaque caller session, independent of --user. */
export function takeOneShotSessionId(args: string[]): string | undefined {
  const idx = args.indexOf("--session-id");
  if (idx < 0) return undefined;
  if (idx + 1 >= args.length || args[idx + 1].startsWith("--")) {
    throw new Error("--session-id requires a session id");
  }
  const sessionId = validateSessionId(args[idx + 1]);
  args.splice(idx, 2);
  return sessionId;
}

/**
 * --history-stdin: read `{"history": [...], "images"?: [...], "slip"?: {...}, "artifact"?: {...}}`
 * from stdin (caller mode only). History, the slip-turn-v1 input and the
 * artifact-turn-v1 input never travel through argv or the environment.
 */
export function takeOneShotHistory(
  args: string[],
  historyMode: RunOptions["historyMode"],
  readStdin: () => string = () => readFileSync(0, "utf-8"),
): Pick<RunOptions, "history" | "images" | "slip" | "artifact" | "market" | "stat"> | undefined {
  const idx = args.indexOf("--history-stdin");
  if (idx < 0) return undefined;
  if (historyMode !== "caller") throw new Error("--history-stdin requires --history-mode caller");
  args.splice(idx, 1);
  // Read outside the parse guard so a stdin failure is not reported as bad JSON.
  const input = readStdin();
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error("--history-stdin expects a JSON object with a history array");
  }
  const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
  const allowed = new Set(["history", "images", "slip", "artifact", "market", "stat"]);
  if (!keys.includes("history") || keys.some((key) => !allowed.has(key))) {
    throw new Error("--history-stdin expects a JSON object with a history array, optional images, slip, artifact, market and stat");
  }
  const { history, images, slip, artifact, market, stat } = parsed as { history: unknown; images?: unknown; slip?: unknown; artifact?: unknown; market?: unknown; stat?: unknown };
  const statInput = stat === undefined ? undefined : parseStatTurnInput(stat);
  if (stat !== undefined && !statInput) throw new Error("--history-stdin stat must be a valid stat-turn-v1 input");
  const marketInput = market === undefined ? undefined : parseMarketTurnInput(market);
  if (market !== undefined && !marketInput) throw new Error("--history-stdin market must be a valid market-turn-v1 input");
  const slipInput = slip === undefined ? undefined : parseSlipTurnInput(slip);
  if (slip !== undefined && !slipInput) throw new Error("--history-stdin slip must be a valid slip-turn-v1 input");
  const artifactInput = artifact === undefined ? undefined : parseArtifactTurnInput(artifact);
  if (artifact !== undefined && !artifactInput) throw new Error("--history-stdin artifact must be a valid artifact-turn-v1 input");
  if (
    images !== undefined &&
    (!Array.isArray(images) || !images.every((img) =>
      img && typeof img === "object" && typeof img.data === "string" && typeof img.mimeType === "string"))
  ) {
    throw new Error("--history-stdin images must be an array of {data, mimeType} strings");
  }
  return {
    history: validateCallerHistory(history),
    ...(images ? { images: images as NonNullable<RunOptions["images"]> } : {}),
    ...(slipInput ? { slip: slipInput } : {}),
    ...(artifactInput ? { artifact: artifactInput } : {}),
    ...(marketInput ? { market: marketInput } : {}),
    ...(statInput ? { stat: statInput } : {}),
  };
}

/**
 * Conversation flags for one-shot queries: --session-id, --history-mode and
 * --history-stdin. Removes them from `args`. Legacy calls without these flags
 * get an empty object, so their run options are unchanged.
 */
export function takeOneShotConversation(
  args: string[],
  readStdin?: () => string,
): Pick<RunOptions, "historyMode" | "sessionId" | "history" | "images" | "slip" | "artifact" | "market" | "stat"> {
  const sessionId = takeOneShotSessionId(args);
  const historyIdx = args.indexOf("--history-mode");
  const historyMode = historyIdx >= 0 ? args[historyIdx + 1] : "engine";
  if (historyMode !== "caller" && historyMode !== "engine") {
    throw new Error("--history-mode must be caller or engine");
  }
  if (historyIdx >= 0) args.splice(historyIdx, 2);
  return {
    ...(historyIdx >= 0 ? { historyMode } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...takeOneShotHistory(args, historyMode, readStdin),
  };
}

/**
 * Reads all of stdin for caller-mode --history-stdin. readFileSync(0) can
 * throw EAGAIN on a nonblocking pipe before the full payload arrives, so
 * large relay payloads are awaited to EOF. Calls that fail before the read (no
 * --history-stdin, not caller mode) never touch stdin.
 */
async function readHistoryStdin(args: string[]): Promise<(() => string) | undefined> {
  const modeIdx = args.indexOf("--history-mode");
  if (!args.includes("--history-stdin") || modeIdx < 0 || args[modeIdx + 1] !== "caller") return undefined;
  try {
    const input = await text(process.stdin);
    return () => input;
  } catch (error: unknown) {
    throw new Error(`--history-stdin could not read stdin: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// bench — run a JSONL dataset headlessly, one JSON line per case
// ---------------------------------------------------------------------------

async function cmdBench(argv: string[]): Promise<void> {
  const fail = (msg: string): never => {
    console.error(`[sportsclaw bench] ${msg}`);
    process.exit(1);
  };

  let opts;
  try {
    opts = parseBenchArgs(argv, takeSamplingArgs);
  } catch (err) {
    fail(`${err instanceof Error ? err.message : String(err)}\n${BENCH_USAGE}`);
    return;
  }

  let text: string;
  try {
    text = readFileSync(opts.datasetPath, "utf-8");
  } catch (err) {
    fail(`cannot read dataset ${opts.datasetPath}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const dataset = parseDataset(text);
  if (dataset.lineCount === 0) fail(`dataset ${opts.datasetPath} has no cases`);

  // A benchmark must be able to pin the exact sports-skills build, so an
  // explicit PYTHON_PATH wins over the managed venv here.
  const pinnedPython = process.env.PYTHON_PATH?.trim() || undefined;
  let resolved = applyConfigToEnv();
  if (!hasUsableAuth(resolved)) fail(missingAuthMessage(resolved));
  if (pinnedPython) {
    resolved = { ...resolved, pythonPath: pinnedPython };
    process.env.PYTHON_PATH = pinnedPython;
  } else {
    const venvResult = ensureVenv(resolved.pythonPath);
    if (venvResult.ok && resolved.pythonPath !== venvResult.pythonPath) {
      resolved = { ...resolved, pythonPath: venvResult.pythonPath };
      process.env.PYTHON_PATH = venvResult.pythonPath;
    }
  }
  // Fail closed: a sports-skills build without record/replay ignores
  // SPORTS_SKILLS_REPLAY and fetches live, while the manifest reports replay.
  const replayMode = (process.env.SPORTS_SKILLS_REPLAY ?? "off").trim().toLowerCase() || "off";
  if (replayMode !== "off" && !(await pythonSupportsReplay(resolved.pythonPath))) {
    fail(
      `SPORTS_SKILLS_REPLAY=${replayMode} but the sports-skills at ${resolved.pythonPath} has no record/replay support. ` +
        "Point PYTHON_PATH at an environment with a sports-skills build that includes it.",
    );
  }
  await ensureDefaultSchemas();

  let engine: sportsclawEngine;
  try {
    engine = new sportsclawEngine({
      provider: resolved.provider,
      ...(resolved.model && { model: resolved.model }),
      pythonPath: resolved.pythonPath,
      routingMode: resolved.routingMode,
      routingMaxSkills: resolved.routingMaxSkills,
      routingAllowSpillover: resolved.routingAllowSpillover,
      verbose: opts.verbose,
      // A benchmark never trades, and never bypasses approval gates.
      allowTrading: false,
      yoloMode: false,
      sampling: opts.sampling,
      ...(opts.answerFrom !== undefined ? { answerFrom: opts.answerFrom } : {}),
      ...(opts.groundingCheck !== undefined ? { groundingCheck: opts.groundingCheck } : {}),
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return;
  }
  await engine.initAsync();

  // Fix the tool surface before any case runs. Default: data tools only.
  // Baseline arms (direct, raw_tools) scope tools per case instead.
  if (opts.arm !== "routed") {
    const surface = opts.arm === "direct" ? "minimal loop, no tools"
      : opts.arm === "raw_tools" ? "minimal loop, each case's skills"
      : "full engine, each case's skills (diagnostic)";
    console.error(`[sportsclaw bench] arm ${opts.arm}: ${surface}`);
  } else if (opts.allTools) {
    console.error("[sportsclaw bench] --all-tools: built-in tools (files, commands, installs) are offered to the model");
  } else if (opts.tools) {
    const missing = unknownTools(opts.tools, engine.listToolNames());
    if (missing.length > 0) fail(`unknown tools in --tools: ${missing.join(", ")}`);
    engine.setToolAllowlist(opts.tools);
  } else {
    const dataTools = withoutExcludedSkills(engine.listDataToolNames());
    if (dataTools.length === 0) {
      fail("no data tools available. Install sports first (`sportsclaw init --all`), or pass --tools / --all-tools.");
    }
    if (dataTools.includes("sports_query")) {
      console.error(
        "[sportsclaw bench] warning: no sport schemas installed, so the generic sports_query tool is offered. " +
          "Results will not be comparable with machines that have sports installed. Run `sportsclaw init --all` " +
          "or pin the surface with --tools.",
      );
    }
    // The web tools are part of the product's default surface, so the bench offers them too.
    engine.setToolAllowlist(webSearchMode() !== "off" ? [...dataTools, WEB_SEARCH_TOOL, WEB_FETCH_TOOL] : dataTools);
  }

  const out = opts.out ? createWriteStream(opts.out, { encoding: "utf-8" }) : null;
  const write = (line: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      const data = JSON.stringify(line) + "\n";
      const target = out ?? process.stdout;
      target.write(data, (err) => (err ? reject(err) : resolve()));
    });

  const summary = await runBench({
    engine,
    dataset,
    datasetPath: opts.datasetPath,
    sportsSkillsVersion: await readSportsSkillsVersion(resolved.pythonPath),
    sportsSkillsSource: await readSportsSkillsSource(resolved.pythonPath),
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    arm: opts.arm,
    caseTimeoutS: opts.caseTimeoutS,
    ...(opts.answerFrom !== undefined ? { answerFrom: opts.answerFrom } : {}),
    ...(opts.groundingCheck !== undefined ? { groundingCheck: opts.groundingCheck } : {}),
    emit: write,
  });
  if (out) await new Promise<void>((resolve) => out.end(resolve));

  console.error(
    `[sportsclaw bench] ${summary.expected} lines: ${summary.ok} ok, ${summary.halted} halted, ` +
      `${summary.errored} error, ${summary.timed_out} timeout, ${summary.invalid} invalid, ${summary.duplicate} duplicate, ` +
      `${summary.not_run} not run · ${summary.tokens.total} tokens · ${summary.wall_ms} ms` +
      (opts.out ? ` → ${opts.out}` : ""),
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// judge-compare — one question set through several decision providers
// ---------------------------------------------------------------------------

async function cmdJudgeCompare(argv: string[]): Promise<void> {
  const fail = (msg: string): never => {
    console.error(`[sportsclaw judge-compare] ${msg}`);
    process.exit(1);
  };
  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  let report: JudgeCompareReport;
  let opts: JudgeCompareArgs;
  try {
    const parsed = (opts = parseJudgeCompareArgs(argv));
    if (!opts.cloudAllowed) {
      throw new Error("this sends each case's state to the judges' hosted services; pass --cloud-allowed to allow it");
    }
    const cases = parseJudgeCases(readFileSync(opts.casesPath, "utf-8"));
    if (cases.length === 0) throw new Error(`${opts.casesPath} has no cases`);
    for (const item of cases) {
      item.media = [...(item.videos ?? []), ...(item.images ?? [])].map((path) =>
        judgeMedia(path, (file) => readFileSync(resolve(dirname(opts.casesPath), file)).toString("base64")));
    }
    const judges = opts.judges.map((judge) =>
      createDecisionProvider({
        ...judge,
        dataPolicy: "cloud_allowed",
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      })
    );
    report = await runJudgeCompare(cases, judges, (done, total) => {
      console.error(`[sportsclaw judge-compare] ${done}/${total}`);
    });
  } catch (err) {
    return fail(`${message(err)}\n${JUDGE_COMPARE_USAGE}`);
  }

  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) writeFileSync(opts.out, text);
  else process.stdout.write(text);

  for (const [model, tally] of Object.entries(report.summary.judges)) {
    const failed = Object.entries(tally.failed).map(([reason, n]) => `${reason} ×${n}`).join(", ");
    console.error(
      `[sportsclaw judge-compare] ${model}: ${tally.answered}/${tally.cases} cases answered` +
        (tally.expected > 0 ? `, ${tally.correct}/${tally.expected} correct` : "") +
        (tally.meanLatencyMs !== undefined ? `, ${tally.meanLatencyMs} ms mean` : "") +
        (failed ? ` · failed: ${failed}` : ""),
    );
  }
  const { questions, agreed } = report.summary.agreement;
  if (questions > 0) console.error(`[sportsclaw judge-compare] judges agree on ${agreed}/${questions} questions`);
  process.exit(0);
}

async function cmdQuery(args: string[]): Promise<void> {
  const verbose = args.includes("--verbose") || args.includes("-v");
  const forcePipe = args.includes("--pipe");
  if (forcePipe) {
    console.error("[sportsclaw] WARNING: --pipe is deprecated, use --json instead.");
  }
  const forceJson = args.includes("--json");
  const yoloMode = args.includes("--yolo");
  const delegated = args.includes("--delegated");
  // Headless only: stream the answer text as text_delta progress lines.
  const streamTextFlag = args.includes("--stream-text");
  const explicitFormat = args.find((a) => a.startsWith("--format="))?.split("=")[1];
  const formatArg = explicitFormat ?? (forcePipe || forceJson ? "markdown" : "cli");

  // Parse --user <id> flag (used by relay/pipe to enable memory & thread persistence)
  const userId = takeOneShotUserId(args);

  // Parse --session-id / --history-mode / --history-stdin (used by relay for
  // caller-owned history). Spread into every engine.run below.
  const conversation = takeOneShotConversation(args, await readHistoryStdin(args));
  const historyMode = conversation.historyMode ?? "engine";

  // Parse --system-prompt <text> flag (used by relay to inject caller context)
  let systemPrompt: string | undefined;
  const systemPromptIdx = args.indexOf("--system-prompt");
  if (systemPromptIdx >= 0 && systemPromptIdx + 1 < args.length) {
    systemPrompt = args[systemPromptIdx + 1];
    args.splice(systemPromptIdx, 2);
  }

  // Sampling pins (--temperature, --seed) and run limits (--no-tools,
  // --max-turns); invalid values fail before any call.
  let sampling;
  let runLimits: ReturnType<typeof takeRunLimits>;
  let timeZone: string | undefined;
  try {
    sampling = takeSamplingArgs(args);
    runLimits = takeRunLimits(args);
    timeZone = takeTimeZone(args);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (forceJson || forcePipe || !process.stdout.isTTY) {
      emitNdjson({ type: "error", error: msg });
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exit(1);
  }

  const agentIds: string[] = [];
  while (args.includes("--agent")) {
    const agentIdx = args.indexOf("--agent");
    if (agentIdx + 1 >= args.length || args[agentIdx + 1].startsWith("--")) {
      throw new Error("--agent requires an agent id");
    }
    agentIds.push(args[agentIdx + 1]);
    args.splice(agentIdx, 2);
  }

  const filteredArgs = args.filter((a) =>
    a !== "--verbose" && a !== "-v" && a !== "--pipe" &&
    a !== "--json" && a !== "--yolo" && a !== "--delegated" && a !== "--stream-text" && !a.startsWith("--format=")
  );
  const prompt = filteredArgs.join(" ");

  if (!prompt) {
    printHelp();
    process.exit(0);
  }

  // Merge config file + env vars (env wins), push into process.env
  let resolved = applyConfigToEnv();

  // No usable credentials anywhere → interactive setup (skip in headless mode)
  if (!hasUsableAuth(resolved)) {
    if (forceJson || !process.stdout.isTTY) {
      emitNdjson({ type: "error", error: missingAuthMessage(resolved) });
      await exitAfterStdoutDrain(1);
    }
    await runConfigFlow();
    resolved = applyConfigToEnv();
  }

  // Ensure managed venv exists
  const venvResult = ensureVenv(resolved.pythonPath);
  if (venvResult.ok && resolved.pythonPath !== venvResult.pythonPath) {
    resolved = { ...resolved, pythonPath: venvResult.pythonPath };
    process.env.PYTHON_PATH = venvResult.pythonPath;
  }

  await ensureDefaultSchemas();

  let engine: sportsclawEngine;
  try {
    engine = new sportsclawEngine({
      provider: resolved.provider,
      ...(resolved.model && { model: resolved.model }),
      pythonPath: resolved.pythonPath,
      routingMode: resolved.routingMode,
      routingMaxSkills: resolved.routingMaxSkills,
      routingAllowSpillover: resolved.routingAllowSpillover,
      verbose,
      allowTrading: true,
      yoloMode,
      sampling,
      // An empty allowlist removes every tool: built-in, sport, MCP and web.
      ...(runLimits.noTools ? { toolAllowlist: [] } : {}),
      ...(runLimits.maxTurns ? { maxTurns: runLimits.maxTurns } : {}),
    });
  } catch (err) {
    // Model/provider misconfiguration (e.g. openai-compatible without a model).
    const msg = err instanceof Error ? err.message : String(err);
    if (forceJson || forcePipe || !process.stdout.isTTY) {
      emitNdjson({ type: "error", error: msg });
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exit(1);
  }

  // Headless NDJSON streaming: --json flag, --pipe flag, or non-TTY stdout.
  // Strips all clack/spinners and emits structured NDJSON lines to stdout.
  const headlessMode = forceJson || forcePipe || !process.stdout.isTTY;

  if (headlessMode) {
    emitNdjson({ type: "start", timestamp: new Date().toISOString(), yolo: yoloMode });
    const sportsSkillsVersion = readSportsSkillsVersion(resolved.pythonPath);
    const sportsSkillsSource = readSportsSkillsSource(resolved.pythonPath);
    const emitManifest = async () => {
      const cfg = engine.manifestConfig;
      emitNdjson({
        type: "manifest",
        ...buildRunManifest({
          sportsclawVersion: engine.packageVersion,
          sportsSkillsVersion: await sportsSkillsVersion,
          sportsSkillsSource: await sportsSkillsSource,
          provider: cfg.provider,
          model: engine.modelId,
          sampling: cfg.sampling,
          maxOutputTokens: cfg.maxOutputTokens,
          maxTurns: cfg.maxTurns,
          thinkingBudget: cfg.thinkingBudget,
          toolAllowlist: cfg.toolAllowlist,
          callerSystemPrompt: systemPrompt,
          trace: engine.lastRunTrace,
        }),
      });
    };
    try {
      let inboundImages: any[] | undefined;
      if (process.env.SPORTSCLAW_INBOUND_IMAGES) {
        try {
          inboundImages = JSON.parse(process.env.SPORTSCLAW_INBOUND_IMAGES);
        } catch (err) {
          console.error("[sportsclaw] Failed to parse SPORTSCLAW_INBOUND_IMAGES env:", err);
        }
      }
      // This run's typed slip and artifact results, captured locally and emitted on its result line.
      let slipResult: SlipTurnResult | undefined;
      let artifactResult: ArtifactTurnResult | undefined;
      let marketResult: MarketTurnResult | undefined;
      let statResult: StatTurnResult | undefined;
      const result = await runOneShotEngine(engine, prompt, {
        historyMode,
        userId,
        systemPrompt,
        agentIds,
        delegated,
        images: inboundImages,
        onProgress: (event) => emitNdjson({ ...event, category: "progress" }),
        streamText: streamTextFlag,
        ...conversation,
        ...(timeZone ? { timeZone } : {}),
        ...(conversation.slip !== undefined
          ? {
              onSlipResult: (typed: SlipTurnResult) => {
                if (slipResult !== undefined) throw new Error("duplicate slip result");
                slipResult = typed;
              },
            }
          : {}),
        ...(conversation.artifact !== undefined
          ? {
              onArtifactResult: (typed: ArtifactTurnResult) => {
                if (artifactResult !== undefined) throw new Error("duplicate artifact result");
                artifactResult = typed;
              },
            }
          : {}),
        ...(conversation.market !== undefined
          ? {
              onMarketResult: (typed: MarketTurnResult) => {
                if (marketResult !== undefined) throw new Error("duplicate market result");
                marketResult = typed;
              },
            }
          : {}),
        ...(conversation.stat !== undefined
          ? {
              onStatResult: (typed: StatTurnResult) => {
                if (statResult !== undefined) throw new Error("duplicate stat result");
                statResult = typed;
              },
            }
          : {}),
      });
      if (conversation.slip !== undefined && slipResult === undefined) {
        throw new Error("slip result missing");
      }
      if (conversation.artifact !== undefined && artifactResult === undefined) {
        throw new Error("artifact result missing");
      }
      if (conversation.market !== undefined && marketResult === undefined) {
        throw new Error("market result missing");
      }
      if (conversation.stat !== undefined && statResult === undefined) {
        throw new Error("stat result missing");
      }
      const formatted = formatResponse(result, formatArg as any);
      for (const img of engine.generatedImages) {
        emitNdjson({ type: "image", data: img.data, mimeType: img.mimeType, prompt: img.prompt });
      }
      for (const vid of engine.generatedVideos) {
        emitNdjson({ type: "video", data: vid.data, mimeType: vid.mimeType, prompt: vid.prompt });
      }
      await emitManifest();
      emitNdjson(oneShotResultEvent(formatted.text, slipResult, artifactResult, marketResult, statResult));
      // The relay answers on the result line; the memory write started after the answer finishes here.
      await engine.settleDeferredMemory();
      await exitAfterStdoutDrain(0);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      try {
        await emitManifest();
      } catch {
        // the error line below is what matters
      }
      emitNdjson({ type: "error", error: msg });
      await exitAfterStdoutDrain(1);
    }
  } else if (verbose) {
    // Verbose mode: no spinner, raw console.error logs
    try {
      const result = await runOneShotEngine(engine, prompt, {
        historyMode,
        userId,
        systemPrompt,
        agentIds,
        delegated,
        ...conversation,
        ...(timeZone ? { timeZone } : {}),
      });
      console.log(renderMarkdown(result));
      await saveGeneratedImages(engine);
      await saveGeneratedVideos(engine);
    } catch (error: unknown) {
      if (error instanceof Error) {
        console.error(`Error: ${error.message}`);
        console.error(error.stack);
      } else {
        console.error("An unknown error occurred:", error);
      }
      process.exit(1);
    }
  } else {
    // Normal mode: show a reasoning spinner
    const s = p.spinner();
    const cancel = setupEscCancellation();
    const tracker = createToolTracker(s, {
      showCancelHint: cancel.showCancelHint,
    });
    s.start("Thinking");
    cancel.activate();
    tracker.start();
    try {
      const result = await runOneShotEngine(engine, prompt, {
        userId,
        historyMode,
        systemPrompt,
        agentIds,
        delegated,
        onProgress: tracker.handler,
        abortSignal: cancel.abortSignal,
        ...conversation,
        ...(timeZone ? { timeZone } : {}),
      });
      s.stop(tracker.doneSummary());
      console.log(renderMarkdown(result));
      await saveGeneratedImages(engine);
      await saveGeneratedVideos(engine);
    } catch (error: unknown) {
      if (cancel.wasCancelled() || isAbortError(error)) {
        s.stop(tracker.cancelledSummary());
        process.exit(130);
      }
      s.stop(tracker.errorSummary());
      if (error instanceof Error) {
        console.error(`Error: ${error.message}`);
      } else {
        console.error("An unknown error occurred:", error);
      }
      process.exit(1);
    } finally {
      tracker.stop();
      cancel.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CLI: `sportsclaw start <platform>` — start a daemon
// ---------------------------------------------------------------------------

/**
 * Parse the first two positionals as (platform, jobId?) for the
 * supervisor subcommands. Returns null + prints a usage hint on bad input.
 *
 * Shape:
 *   <platform>                — simple platforms (discord/telegram/watch)
 *   operator <jobId>          — operator daemons require a jobId
 *
 * Returns: { platform, jobId? } on success; null on failure (caller exits).
 */
function parseDaemonTarget(
  verb: string,
  args: string[],
): { platform: DaemonPlatform; jobId?: string } | null {
  const platform = args[0]?.toLowerCase();
  if (!platform || !isValidPlatform(platform)) {
    console.error(
      `Usage: sportsclaw ${verb} <discord|telegram|watch|operator <jobId>>`,
    );
    return null;
  }
  if (platformRequiresJobId(platform)) {
    const jobId = args[1];
    if (!jobId) {
      console.error(`Usage: sportsclaw ${verb} operator <jobId>`);
      return null;
    }
    if (args.length > 2 && verb !== "logs") {
      console.error(
        `Usage: sportsclaw ${verb} operator <jobId> — unexpected arg "${args[2]}"`,
      );
      return null;
    }
    return { platform, jobId };
  }
  if (args.length > 1 && verb !== "logs") {
    console.error(
      `Usage: sportsclaw ${verb} ${platform} — does not take additional args (got "${args[1]}")`,
    );
    return null;
  }
  return { platform };
}

function cmdStart(args: string[]): void {
  const target = parseDaemonTarget("start", args);
  if (!target) process.exit(1);
  daemonStart(target.platform, target.jobId);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw stop <platform>` — stop a daemon
// ---------------------------------------------------------------------------

function cmdStop(args: string[]): void {
  const target = parseDaemonTarget("stop", args);
  if (!target) process.exit(1);
  daemonStop(target.platform, target.jobId);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw status` — show daemon status (all platforms)
// ---------------------------------------------------------------------------

function cmdStatus(): void {
  daemonStatus();
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw restart <platform>` — restart a running daemon
// ---------------------------------------------------------------------------

function cmdRestart(args: string[]): void {
  const target = parseDaemonTarget("restart", args);
  if (!target) process.exit(1);
  daemonRestart(target.platform, target.jobId);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw logs <platform> [--lines N]` — tail daemon logs
// ---------------------------------------------------------------------------

function cmdLogs(args: string[]): void {
  // Pull --lines out of args before positional parsing so the count works
  // for both `logs discord 100` and `logs operator <jobId> 100`.
  let lines = 50;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--lines") {
      const n = Number.parseInt(args[++i], 10);
      if (Number.isFinite(n) && n > 0) lines = n;
    } else if (a.startsWith("--lines=")) {
      const n = Number.parseInt(a.slice("--lines=".length), 10);
      if (Number.isFinite(n) && n > 0) lines = n;
    } else {
      positional.push(a);
    }
  }
  // Backwards compat: if a final positional is purely numeric, treat it as N.
  if (positional.length >= 2) {
    const tail = positional[positional.length - 1];
    if (/^\d+$/.test(tail)) {
      const n = Number.parseInt(tail, 10);
      if (n > 0) lines = n;
      positional.pop();
    }
  }
  const target = parseDaemonTarget("logs", positional);
  if (!target) process.exit(1);
  daemonLogs(target.platform, lines, target.jobId);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw watch` — realtime data watcher
// ---------------------------------------------------------------------------

async function cmdWatch(args: string[]): Promise<void> {
  // Parse flags
  const flags = new Map<string, string>();
  const positional: string[] = [];

  for (const arg of args) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        flags.set(arg.slice(2), "true");
      }
    } else {
      positional.push(arg);
    }
  }

  const configPath = flags.get("config");

  // Resolve engine config for Python bridge
  const resolved = resolveConfig();
  applyConfigToEnv();
  const engineConfig = { pythonPath: resolved.pythonPath };

  let manager: WatchManager;

  if (configPath) {
    // Multi-watcher mode from config file
    try {
      manager = await WatchManager.fromConfigFile(configPath, engineConfig);
    } catch (err) {
      console.error(
        `Failed to load watch config from ${configPath}:`,
        err instanceof Error ? err.message : err,
      );
      process.exit(1);
    }
  } else {
    // Single watcher mode: sportsclaw watch <sport> <command> [flags]
    const sport = positional[0];
    const command = positional[1];

    if (!sport || !command) {
      console.log("Usage:");
      console.log("  sportsclaw watch <sport> <command> [--interval=30] [--output=stdout|relay|file]");
      console.log("  sportsclaw watch --config=~/.sportsclaw/watchers.json");
      console.log("");
      console.log("Examples:");
      console.log("  sportsclaw watch nba get_scoreboard --interval=10");
      console.log("  sportsclaw watch nfl get_standings --interval=60 --output=relay");
      console.log("  sportsclaw watch soccer get_season_standings --interval=300 --output=file");
      process.exit(1);
    }

    const config: WatcherConfig = {
      sport,
      command,
      intervalSeconds: parseInt(flags.get("interval") ?? "30", 10),
      output: (flags.get("output") as WatchOutputMode) ?? "stdout",
      channel: flags.get("channel"),
      filePath: flags.get("file"),
    };

    // Parse extra args for the Python bridge (--arg_name=value)
    const bridgeArgs: Record<string, unknown> = {};
    for (const [key, value] of flags) {
      if (!["interval", "output", "channel", "file", "config"].includes(key)) {
        bridgeArgs[key] = value === "true" ? true : value;
      }
    }
    if (Object.keys(bridgeArgs).length > 0) {
      config.args = bridgeArgs;
    }

    manager = new WatchManager();
    manager.addWatcher(config, engineConfig);
  }

  console.log(`\n${manager.size} watcher(s) running. Press Ctrl+C to stop.\n`);

  // Graceful shutdown
  const shutdown = async () => {
    console.log("\nShutting down watchers...");
    await manager.stopAll();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep process alive
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw mcp` — MCP server management
// ---------------------------------------------------------------------------

function serverNameFromUrl(url: string): string {
  try {
    const hostname = new URL(url).hostname;
    // e.g. "mcp-sports-data.example.org" → "sports-data"
    const parts = hostname.split(".");
    const sub = parts[0];
    // Strip common prefixes like "machina-podcasts-"
    return sub.replace(/^machina-podcasts-/, "").replace(/^mcp-/, "") || sub;
  } catch {
    return "mcp-server";
  }
}

async function cmdMcp(args: string[]): Promise<void> {
  const sub = args[0];

  if (sub === "add") {
    const url = args[1];
    if (!url) {
      console.error("Usage: sportsclaw mcp add <url> [--name <name>] [--token <token>] [--description <desc>]");
      console.error("Example: sportsclaw mcp add https://my-pod.machina.gg/mcp/sse --name my-pod");
      process.exit(1);
    }

    // Parse optional flags
    let name: string | undefined;
    let token: string | undefined;
    let description: string | undefined;
    let timeoutMs: number | undefined;

    for (let i = 2; i < args.length; i++) {
      if ((args[i] === "--name" || args[i] === "-n") && args[i + 1]) {
        name = args[++i];
      } else if ((args[i] === "--token" || args[i] === "-t") && args[i + 1]) {
        token = args[++i];
      } else if ((args[i] === "--description" || args[i] === "-d") && args[i + 1]) {
        description = args[++i];
      } else if (args[i] === "--timeout" && args[i + 1]) {
        timeoutMs = Number.parseInt(args[++i], 10);
      }
    }

    // Auto-derive name from URL if not provided
    if (!name) {
      name = serverNameFromUrl(url);
    }

    // Validate name
    if (!isValidMcpServerName(name)) {
      console.error(`Invalid server name "${name}". Use only alphanumeric, hyphens, and underscores.`);
      process.exit(1);
    }

    // Build server config
    const configs = loadMcpConfigs();
    const collision = envKeyCollision(name, configs);
    if (collision) {
      console.error(`Server name "${name}" shares a token slot with existing server "${collision}". Remove it first or use a distinct name.`);
      process.exit(1);
    }
    const isUpdate = name in configs;
    const config: McpServerConfig = {
      url,
      ...(description ? { description } : {}),
      ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    };

    configs[name] = config;
    saveMcpConfigs(configs);

    // Store token in ~/.sportsclaw/.env (not in mcp.json — keep secrets separate)
    if (token) {
      const envKey = mcpEnvKey(name);
      writeEnvVar(ENV_PATH, envKey, token);
      console.log(pc.dim(`Token saved to ${ENV_PATH} as ${envKey}`));
    }

    console.log(
      isUpdate
        ? pc.green(`Updated MCP server "${name}"`)
        : pc.green(`Added MCP server "${name}"`)
    );
    console.log(`  URL: ${url}`);
    if (description) console.log(`  Description: ${description}`);
    if (timeoutMs) console.log(`  Timeout: ${timeoutMs}ms`);
    console.log(pc.dim(`Config: ${getMcpConfigPath()}`));

    if (!token) {
      const envKey = mcpEnvKey(name);
      console.log("");
      console.log(pc.yellow("No token provided. If the server requires auth, add one:"));
      console.log(`  sportsclaw mcp add ${url} --name ${name} --token <your-token>`);
      console.log(pc.dim(`  Or set ${envKey} in your environment`));
    }

  } else if (sub === "remove") {
    const name = args[1];
    if (!name) {
      console.error("Usage: sportsclaw mcp remove <name>");
      process.exit(1);
    }

    if (removeMcpConfig(name)) {
      console.log(pc.green(`Removed MCP server "${name}"`));
    } else {
      console.error(`No MCP server found with name "${name}".`);
      const configs = loadMcpConfigs();
      if (Object.keys(configs).length > 0) {
        console.error(`Available: ${Object.keys(configs).join(", ")}`);
      }
      process.exit(1);
    }

  } else if (sub === "list" || !sub) {
    const configs = loadMcpConfigs();
    const names = Object.keys(configs);

    if (names.length === 0) {
      console.log("No MCP servers configured.");
      console.log("");
      console.log("Add one with:");
      console.log("  sportsclaw mcp add <url> --name <name> --token <token>");
      return;
    }

    console.log(pc.bold(`MCP Servers (${names.length})`) + `  ${pc.dim(getMcpConfigPath())}`);
    console.log("");
    for (const [name, config] of Object.entries(configs)) {
      const desc = config.description ? pc.dim(` — ${config.description}`) : "";
      const timeout = config.timeoutMs ? pc.dim(` [${config.timeoutMs}ms]`) : "";
      console.log(`  ${pc.cyan(name.padEnd(24))} ${config.url}${desc}${timeout}`);
      if (config.tools?.length) {
        console.log(`  ${" ".repeat(24)} ${pc.dim(`tools: ${config.tools.join(", ")}`)}`);
      }
    }
    console.log("");

  } else if (sub === "warm") {
    // Rediscover every server's tools and pod inventory and rewrite the cache,
    // so the next query process starts from it (a host runs this at start and
    // before the cache TTL ends; a cold discovery costs seconds per question).
    const manager = new McpManager(false, true);
    const started = Date.now();
    try {
      await manager.connectAll();
    } finally {
      await manager.disconnectAll();
    }
    console.log(JSON.stringify({ warmed: manager.serverCount, ms: Date.now() - started }));
  } else {
    console.error(`Unknown mcp subcommand: "${sub}"`);
    console.error("Usage: sportsclaw mcp [add|remove|list|warm]");
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw login <provider>` — opt into OAuth-based authentication
// ---------------------------------------------------------------------------

async function cmdLogin(args: string[]): Promise<void> {
  const target = args[0];
  if (target !== "claude") {
    console.error(
      `Unknown login target: "${target ?? ""}". Currently supported: ${pc.cyan("claude")}.`,
    );
    console.error("Example: sportsclaw login claude");
    process.exit(1);
  }

  const session = inspectClaudeCodeSession();
  if (!session.available) {
    console.error(pc.red("No Claude Code session found."));
    console.error(`  ${session.reason ?? "Install Claude Code and run `claude login` first."}`);
    console.error(`  https://docs.anthropic.com/en/docs/claude-code`);
    process.exit(1);
  }

  setAnthropicAuthMethod("oauth_claude_code");

  const sub = session.subscriptionType ? `Claude Code ${session.subscriptionType}` : "Claude Code";
  const minLeft = Math.max(0, Math.floor((session.expiresInMs ?? 0) / 60_000));
  console.log(pc.green(`Signed in via ${sub}.`));
  console.log(pc.dim(`  Source: ${session.source}, access token valid for ${minLeft} min.`));
  console.log(pc.dim(`  Anthropic API key is no longer required (env still wins if set).`));
  console.log("");
  console.log(`Run ${pc.cyan("sportsclaw doctor")} to verify, or ${pc.cyan("sportsclaw logout claude")} to revert.`);
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw logout <provider>` — back to API key
// ---------------------------------------------------------------------------

function cmdLogout(args: string[]): void {
  const target = args[0];
  if (target !== "claude") {
    console.error(
      `Unknown logout target: "${target ?? ""}". Currently supported: ${pc.cyan("claude")}.`,
    );
    process.exit(1);
  }

  const before = getAuthMethods().anthropic;
  if (before !== "oauth_claude_code") {
    console.log(pc.dim("Claude Code OAuth was not enabled — nothing to do."));
    return;
  }

  setAnthropicAuthMethod(undefined);
  console.log(pc.green("Disabled Claude Code OAuth."));
  console.log(pc.dim("  Claude Code's own session was not touched."));
  console.log(pc.dim("  Anthropic calls will now use ANTHROPIC_API_KEY (env or keychain)."));
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw --help` — usage text
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log(`sportsclaw Engine v${PKG_VERSION}`);
  console.log("");
  console.log("Usage:");
  console.log('  sportsclaw "<prompt>"              Run a one-shot sports query');
  console.log("  sportsclaw chat                    Start an interactive conversation (REPL)");
  console.log("  sportsclaw setup [prompt]           AI-guided setup wizard");
  console.log("  sportsclaw doctor                  Check setup and diagnose issues");
  console.log("  sportsclaw health [--json] [--local]  Check system health and status");
  console.log("  sportsclaw selftest [--quick] [--sport <s>] [--json] [--live]  Run schema smoke tests");
  console.log("  sportsclaw config                  Run interactive configuration wizard");
  console.log("  sportsclaw channels                Configure Discord & Telegram tokens");
  console.log("  sportsclaw login claude            Sign in via existing Claude Code session");
  console.log("  sportsclaw logout claude           Stop using Claude Code OAuth (revert to API key)");
  console.log("  sportsclaw add <sport>             Add a sport schema (e.g. nfl-data, nba-data)");
  console.log("  sportsclaw remove <sport>          Remove a sport schema");
  console.log("  sportsclaw list [--json]           List all installed schemas and support modules");
  console.log("  sportsclaw bench <dataset.jsonl> [--out f] [--limit n] [--arm routed|raw-tools|direct] [--case-timeout s] [--tools a,b|--all-tools]  Run a dataset, one JSON line per case");
  console.log("  sportsclaw judge-compare <cases.jsonl> --cloud-allowed [--judges jev,gemini] [--out f] [--timeout ms]  Run one question set through several decision providers");
  console.log("  sportsclaw init                    Interactive sport selection & install");
  console.log("  sportsclaw init --all              Bootstrap all 14 default sport schemas");
  console.log("  sportsclaw listen <platform>       Start a chat listener (discord, telegram)");
  console.log("  sportsclaw operate --job <jobId>   Run an autonomous operator daemon (foreground)");
  console.log("  sportsclaw operate --list          List configured operator jobs");
  console.log("  sportsclaw openshell doctor        Diagnose OpenShell prereqs (optional integration)");
  console.log("  sportsclaw openshell setup         Print a non-mutating OpenShell 0.1.x setup recipe");
  console.log("  sportsclaw quickstart --host brev|nim --model <id> --out <dir>  Write an offline hosted-model launch bundle");
  console.log("  sportsclaw start <platform>        Start a listener as a background daemon");
  console.log("  sportsclaw start operator <jobId>  Start a supervised operator daemon");
  console.log("  sportsclaw stop <platform>         Stop a running daemon");
  console.log("  sportsclaw status                  Show daemon status (all platforms + operator jobs)");
  console.log("  sportsclaw restart <platform>      Restart a running daemon");
  console.log("  sportsclaw logs <platform>         Tail daemon log output");
  console.log("  sportsclaw agents                  List installed agents");
  console.log("  sportsclaw mcp add <url>           Connect an MCP server (Machina pod, etc.)");
  console.log("  sportsclaw mcp remove <name>       Disconnect an MCP server");
  console.log("  sportsclaw mcp list                List configured MCP servers");
  console.log("  sportsclaw machina quote nfl|fpl|snapshot|schedule|resolve|compare|wc_<meter>|league_<meter>|market_analysis|market_history|market_movers|player_trend  Read a listing without purchasing");
  console.log("  sportsclaw machina connect [proj]  Connect a Machina premium pod (via machina-cli)");
  console.log("  sportsclaw games prepare ...       Validate a versioned game build brief");
  console.log("  sportsclaw games submit ... --yes  Submit the pinned brief to Factory");
  console.log("  sportsclaw recap premier-league   Build a gated Monday recap review package");
  console.log("  sportsclaw watch <sport> <command>  Watch an endpoint for realtime changes");
  console.log("  sportsclaw watch --config=<path>   Run multiple watchers from config file");
  console.log("  sportsclaw plugin install <name>   Install an optional plugin");
  console.log("  sportsclaw plugin list             List installed plugins");
  console.log("");
  console.log("Default skills (selected during first-run config):");
  console.log("  football-data, nfl-data, nba-data, nhl-data, mlb-data, wnba-data,");
  console.log("  tennis-data, cfb-data, cbb-data, golf-data, fastf1, kalshi,");
  console.log("  polymarket, sports-news");
  console.log("  See https://sports-skills.sh for details.");
  console.log("");
  console.log("Options:");
  console.log("  --verbose, -v    Enable verbose logging");
  console.log("  --yolo           Bypass all Y/n approval prompts (autonomous execution)");
  console.log("  --json           Force headless NDJSON output (no spinners/clack)");
  console.log("  --pipe           Alias for --json (legacy)");
  console.log("  --stream-text    With --json: stream answer text as text_delta progress lines");
  console.log("  --agent <id>     Select exactly one active native agent");
  console.log("  --temperature <n> Pin sampling temperature (0-2) for every model call");
  console.log("  --seed <n>       Pin the sampling seed where the provider supports one");
  console.log("  --no-tools       Offer the model no tools; it answers from the prompt alone");
  console.log(`  --max-turns <n>  Cap the run at n model steps (1-${DEFAULT_CONFIG.maxTurns})`);
  console.log("  --time-zone <zone>  IANA zone for this run's local date and \"today\" (e.g. America/New_York)");
  console.log("  --help, -h       Show this help message");
  console.log("");
  console.log("Configuration:");
  console.log("  Config file: ~/.sportsclaw/config.json (created by `sportsclaw config`)");
  console.log("  Environment variables override config file values.");
  console.log("");
  console.log("Environment:");
  console.log("  sportsclaw_PROVIDER     LLM provider: anthropic, openai, google, azure-foundry, openai-compatible, or gateway (default: anthropic)");
  console.log("  sportsclaw_MODEL        Model override (default: depends on provider)");
  console.log("  ANTHROPIC_API_KEY       API key for Anthropic (required when provider=anthropic)");
  console.log("  OPENAI_API_KEY          API key for OpenAI (required when provider=openai)");
  console.log("  GOOGLE_GENERATIVE_AI_API_KEY  API key for Google Gemini (when provider=google, auth mode api_key)");
  console.log("  GOOGLE_AUTH_MODE        api_key (default) | vertex (Vertex AI via Application Default Credentials)");
  console.log("  GOOGLE_VERTEX_PROJECT   Google Cloud project (required when GOOGLE_AUTH_MODE=vertex)");
  console.log("  GOOGLE_VERTEX_LOCATION  Vertex location (default: global)");
  console.log("  AZURE_FOUNDRY_API_KEY   API key for Azure Foundry (when provider=azure-foundry, auth mode api_key)");
  console.log("  OPENAI_COMPATIBLE_BASE_URL  Chat Completions endpoint, e.g. http://localhost:8000/v1 (provider=openai-compatible)");
  console.log("  OPENAI_COMPATIBLE_API_KEY   Optional bearer key for that endpoint");
  console.log("  AZURE_FOUNDRY_BASE_URL  Foundry endpoint, e.g. https://<res>.openai.azure.com/openai/v1");
  console.log("  AZURE_FOUNDRY_API_MODE  auto | chat_completions | responses | codex_responses | anthropic_messages");
  console.log("  AZURE_FOUNDRY_AUTH_MODE api_key (default) | entra_id (DefaultAzureCredential via @azure/identity)");
  console.log("  AZURE_FOUNDRY_SCOPE     Entra ID token scope (default: https://ai.azure.com/.default)");
  console.log("  AZURE_FOUNDRY_API_VERSION  Optional api-version query appended to Foundry calls");
  console.log("  PYTHON_PATH             Path to Python interpreter (default: auto-detect)");
  console.log("  sportsclaw_SCHEMA_DIR   Custom schema storage directory");
  console.log("  DISCORD_BOT_TOKEN       Discord bot token (for listen discord)");
  console.log("  DISCORD_PREFIX          Command prefix for Discord bot (default: !sportsclaw)");
  console.log("  TELEGRAM_BOT_TOKEN      Telegram bot token (for listen telegram)");
  console.log("  ALLOWED_USERS           Comma-separated user IDs for listener whitelist");
  console.log("");
  console.log("  Discord can also be configured via `sportsclaw config` or in-chat.");
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw config` — interactive configuration wizard
// ---------------------------------------------------------------------------

async function cmdConfig(_opts?: { fromChat?: boolean }): Promise<void> {
  await runConfigFlow();
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw channels` — channel token wizard
// ---------------------------------------------------------------------------

async function cmdChannels(_opts?: { fromChat?: boolean }): Promise<void> {
  await runChannelsFlow();
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw agents` — list installed agents
// ---------------------------------------------------------------------------

function readAgentInput(): Record<string, unknown> {
  const raw = readFileSync(0, "utf-8");
  if (!raw.trim()) throw new Error("Agent JSON input is required on stdin");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Agent JSON input must be an object");
  }
  return parsed as Record<string, unknown>;
}

function cmdAgents(args: string[] = []): void {
  if (needsAgentBootstrap()) {
    bootstrapDefaultAgents();
  }
  const json = args.includes("--json");
  const command = args.find((arg) => !arg.startsWith("--"));
  const commandIndex = command ? args.indexOf(command) : -1;
  const id = commandIndex >= 0 ? args.slice(commandIndex + 1).find((arg) => !arg.startsWith("--")) : undefined;

  let result: unknown;
  if (command === "get") {
    if (!id) throw new Error("agents get requires an agent id");
    const agent = loadAgent(id);
    if (!agent) throw new Error(`Agent "${id}" not found`);
    result = agent;
  } else if (command === "create") {
    result = createAgent(readAgentInput() as unknown as Parameters<typeof createAgent>[0]);
  } else if (command === "update") {
    if (!id) throw new Error("agents update requires an agent id");
    result = updateAgent(id, readAgentInput() as Parameters<typeof updateAgent>[1]);
  } else if (command === "inactivate") {
    if (!id) throw new Error("agents inactivate requires an agent id");
    result = inactivateAgent(id);
  } else if (command && command !== "list") {
    throw new Error(`Unknown agents command: ${command}`);
  } else {
    result = listAgents({ includeInactive: args.includes("--all") });
  }

  if (json) {
    console.log(JSON.stringify({ status: true, data: result }));
    return;
  }

  const agents = Array.isArray(result) ? result : [result];
  if (agents.length === 0) {
    console.log("No agents installed.");
    console.log(`Create agent files in: ${getAgentsDir()}/`);
    return;
  }

  console.log(pc.bold(`Agents (${agents.length})`) + `  ${pc.dim(getAgentsDir())}`);
  console.log("");
  for (const agent of agents) {
    const skills = agent.skills.length > 0
      ? pc.dim(agent.skills.join(", "))
      : pc.dim("all skills");
    console.log(`  ${pc.cyan(agent.id.padEnd(14))} ${agent.name.padEnd(18)} ${skills}`);
  }
  console.log("");
  console.log(pc.dim("Add custom agents by creating .md files in the agents directory."));
}

// ---------------------------------------------------------------------------
// CLI: `sportsclaw setup [prompt]` — AI-native setup wizard
// ---------------------------------------------------------------------------

async function cmdSetup(args: string[], _opts?: { fromChat?: boolean }): Promise<void> {
  const prompt = args.filter((a) => !a.startsWith("-")).join(" ").trim() || undefined;
  await runSetup(prompt);
}

// ---------------------------------------------------------------------------
// Analytics Command
// ---------------------------------------------------------------------------

function cmdAnalytics(args: string[], _opts?: { fromChat?: boolean }): void {
  const subCmd = args[0];

  if (subCmd === "report" || !subCmd) {
    // Default: print full report
    console.log(generateAnalyticsReport());
    return;
  }

  if (subCmd === "json") {
    // Export as JSON for programmatic access
    const stats = getAggregateStats();
    const tools = getToolMetrics();
    console.log(JSON.stringify({ stats, tools }, null, 2));
    return;
  }

  if (subCmd === "tools") {
    // Just tool metrics
    const tools = getToolMetrics();
    console.log(pc.bold("Tool Metrics"));
    console.log("");
    const sorted = Object.entries(tools).sort((a, b) => b[1].callCount - a[1].callCount);
    for (const [name, m] of sorted.slice(0, 20)) {
      const successRate = ((m.successCount / m.callCount) * 100).toFixed(1);
      const status = m.failCount > 0 ? pc.yellow(`${m.failCount} fails`) : pc.green("ok");
      console.log(
        `  ${name.padEnd(40)} ${String(m.callCount).padStart(6)} calls  ${successRate}% success  ${status}`
      );
    }
    return;
  }

  if (subCmd === "summary") {
    // Quick summary
    const stats = getAggregateStats();
    console.log(pc.bold("sportsclaw Analytics Summary"));
    console.log("");
    console.log(`  Queries:      ${stats.totalQueries.toLocaleString()}`);
    console.log(`  Users:        ${stats.uniqueUsers.toLocaleString()}`);
    console.log(`  Success Rate: ${(stats.successRate * 100).toFixed(1)}%`);
    console.log(`  Avg Latency:  ${stats.avgLatencyMs}ms`);
    console.log(`  Last Updated: ${stats.lastUpdated}`);
    return;
  }

  console.log("Usage: sportsclaw analytics [report|json|tools|summary]");
  console.log("");
  console.log("  report   Full markdown report (default)");
  console.log("  json     Export all data as JSON");
  console.log("  tools    Tool call metrics");
  console.log("  summary  Quick stats summary");
}

// ---------------------------------------------------------------------------
// Main — route subcommands
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // Game brief validation must not load user profile or credential files.
  if (args[0] === "games") {
    return cmdGames(args.slice(1));
  }
  // Offline bundle generator: must not read saved config or credentials, and
  // owns its own --help.
  if (args[0] === "quickstart") {
    return cmdQuickstart(args.slice(1));
  }
  // Offline too: prints a skill's media bundle hash for the operator's job allowlist.
  if (args[0] === "media") {
    return cmdMedia(args.slice(1));
  }

  // Load ~/.sportsclaw/.env and persisted config into process.env before any
  // routing, so every command sees the same precedence (shell env > .env >
  // config.json). Commands like `doctor` and `health` read process.env directly.
  applyConfigToEnv();

  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  // No arguments: show help, or trigger config if no usable credentials
  if (args.length === 0) {
    const resolved = resolveConfig();
    if (!hasUsableAuth(resolved)) {
      await runConfigFlow();
      applyConfigToEnv();
    }
    printHelp();
    process.exit(0);
  }

  const subcommand = args[0];
  const subArgs = args.slice(1);

  switch (subcommand) {
    case "setup":
      return cmdSetup(subArgs);
    case "config":
      return cmdConfig();
    case "channels":
      return cmdChannels();
    case "login":
      return cmdLogin(subArgs);
    case "logout":
      return cmdLogout(subArgs);
    case "chat":
      return cmdChat(subArgs);
    case "doctor":
      return cmdDoctor();
    case "health":
      return cmdHealth(subArgs);
    case "selftest":
      return cmdSelftest(subArgs);
    case "bench":
      return cmdBench(subArgs);
    case "judge-compare":
      return cmdJudgeCompare(subArgs);
    case "add":
      return cmdAdd(subArgs);
    case "remove":
      return cmdRemove(subArgs);
    case "list":
      return cmdList(subArgs);
    case "init":
      return cmdInit(subArgs);
    case "listen":
      return cmdListen(subArgs);
    case "start":
      return cmdStart(subArgs);
    case "stop":
      return cmdStop(subArgs);
    case "status":
      return cmdStatus();
    case "restart":
      return cmdRestart(subArgs);
    case "logs":
      return cmdLogs(subArgs);
    case "operate":
      return cmdOperate(subArgs);
    case "openshell":
      return cmdOpenshell(subArgs);
    case "agents":
      return cmdAgents(subArgs);
    case "analytics":
      return cmdAnalytics(subArgs);
    
    case "clip":
      await cmdClip(subArgs);
      break;
    case "highlights":
      return cmdHighlights(subArgs);
case "plugin":
      return cmdPlugin(subArgs);
    case "mcp":
      return cmdMcp(subArgs);
    case "machina":
      return cmdMachina(subArgs);
    case "recap":
      try {
        return await cmdPremierLeagueRecap(subArgs);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        return;
      }
    case "watch":
      return cmdWatch(subArgs);
    default:
      // Not a subcommand — treat the entire args as a query prompt
      return cmdQuery(args);
  }
}

/** `sportsclaw media bundle-hash <skill dir>`: the bundleSha256 to put in SPORTSCLAW_MEDIA_JOB_ALLOWLIST. */
async function cmdMedia(args: string[]): Promise<void> {
  if (args[0] !== "bundle-hash" || args.length !== 2) {
    console.error("Usage: sportsclaw media bundle-hash <skill dir>");
    process.exitCode = 1;
    return;
  }
  try {
    console.log(await bundleSha256(args[1]));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

import { realpathSync } from "node:fs";

// Run if executed directly
let isMain = false;
try {
  const fileUrlPath = fileURLToPath(import.meta.url);
  const realArgv1 = realpathSync(process.argv[1]);
  const realFileUrlPath = realpathSync(fileUrlPath);
  isMain = realArgv1 === realFileUrlPath;
} catch (e) {
  isMain = process.argv[1] === fileURLToPath(import.meta.url);
}

if (isMain) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
