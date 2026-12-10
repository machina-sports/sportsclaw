/**
 * sportsclaw Engine — Schema Injection (Phase 3)
 *
 * Handles fetching sport-specific tool schemas from the Python `sports-skills`
 * package, persisting them to disk, and loading them at engine startup.
 *
 * Flow:
 *   1. `sportsclaw add nfl`
 *   2. Runs `python3 -m sports_skills nfl schema` → JSON tool definitions
 *   3. Saves to ~/.sportsclaw/schemas/nfl.json
 *   4. On next engine run, schemas are loaded and injected into the tool registry
 */

import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { SportSchema, sportsclawConfig } from "./types.js";
import { buildSubprocessEnv } from "./tools.js";
import { SPORTS_SKILLS_VERSION_SCRIPT } from "./run-manifest.js";
import { buildSportsSkillsRepairCommand, checkPythonVersion, MIN_PYTHON_VERSION } from "./python.js";

// ---------------------------------------------------------------------------
// Default skills — the sports-skills that ship with sportsclaw
// See https://sports-skills.sh
// ---------------------------------------------------------------------------

/** Sports installed by default (`sportsclaw init --all`). */
export const DEFAULT_SPORT_SKILLS = [
  "football",
  "nfl",
  "nba",
  "nhl",
  "mlb",
  "wnba",
  "tennis",
  "cfb",
  "cbb",
  "golf",
  "f1",
  "cricket",
  "volleyball",
  "xctf",
  "mma",
] as const;

/** Sports available on request but not installed by default. */
export const OPTIONAL_SPORT_SKILLS = ["esports"] as const;

/** Non-sport modules (markets, news, tooling) installed by default. */
export const DEFAULT_SUPPORT_SKILLS = [
  "kalshi",
  "polymarket",
  "news",
  "metadata",
  "betting",
  "markets",
] as const;

/** Non-sport modules available on request but not installed by default. */
export const OPTIONAL_SUPPORT_SKILLS = ["polymarket-trading"] as const;

export const DEFAULT_SKILLS = [
  ...DEFAULT_SPORT_SKILLS,
  ...DEFAULT_SUPPORT_SKILLS,
] as const;

// ---------------------------------------------------------------------------
// Human-readable skill descriptions (used in config flow + system prompt)
// ---------------------------------------------------------------------------

export const SKILL_DESCRIPTIONS: Record<string, string> = {
  football: "Football (soccer) — 33 leagues and cups: scores, standings, lineups, xG, transfers, top scorers via ESPN, Understat, FPL & Transfermarkt",
  nfl: "NFL — scores, standings, rosters, play-by-play via ESPN; EPA, Next Gen Stats & snap counts via nflverse",
  nba: "NBA — scores, standings, rosters, play-by-play via ESPN; advanced stats, lineups & clutch via NBA Stats",
  nhl: "NHL — scores, standings, rosters, play-by-play via ESPN; 5-on-5, shot-attempt & per-60 reports via the NHL stats site",
  mlb: "MLB — scores, standings, rosters, play-by-play via ESPN; pitch-level data & Statcast leaderboards via MLB Stats & Baseball Savant",
  wnba: "WNBA — scores, standings, rosters, play-by-play via ESPN; league player & team dashboards via WNBA Stats",
  tennis: "Tennis — ATP & WTA scores, rankings, player profiles and season results across tournaments via ESPN",
  cfb: "College Football — FBS & FCS scores, rankings, standings and season leaders via ESPN",
  cbb: "College Basketball — Division I scores, rankings, bracket, season leaders and four factors via ESPN",
  golf: "Golf — PGA Tour, LPGA, DP World Tour leaderboards via ESPN; PGA Tour strokes gained",
  f1: "Formula 1 — race results, lap timing, strategy via FastF1",
  cricket: "Cricket — live scores via ESPN + historical data via Cricsheet",
  volleyball: "Volleyball — Dutch leagues & national teams via Nevobo",
  xctf: "Cross Country & Track — NCAA results via TFRRS & The Stride Report",
  mma: "MMA (UFC) — events, fight results and fight stats (strikes, takedowns, control) via ESPN, Wikipedia fallback",
  kalshi: "Kalshi — CFTC-regulated prediction markets & event contracts",
  polymarket: "Polymarket — decentralized prediction markets & odds",
  news: "Sports News — headlines & articles via RSS feeds & Google News",
  metadata: "Metadata — team & player facts and logos via Wikidata & TheSportsDB",
  betting: "Betting Analysis — odds conversion, de-vigging, edge detection, Kelly criterion",
  markets: "Markets — unified prediction market dashboard connecting ESPN with Kalshi & Polymarket",
};

// ---------------------------------------------------------------------------
// Catalog categorization
// ---------------------------------------------------------------------------

export type SchemaCategory =
  | "default-sport"
  | "optional-sport"
  | "default-support"
  | "optional-support"
  | "unknown";

/** Classify a schema name against the known catalog. */
export function categorizeSchema(name: string): SchemaCategory {
  if ((DEFAULT_SPORT_SKILLS as readonly string[]).includes(name)) return "default-sport";
  if ((OPTIONAL_SPORT_SKILLS as readonly string[]).includes(name)) return "optional-sport";
  if ((DEFAULT_SUPPORT_SKILLS as readonly string[]).includes(name)) return "default-support";
  if ((OPTIONAL_SUPPORT_SKILLS as readonly string[]).includes(name)) return "optional-support";
  return "unknown";
}

export interface InstalledSchemaSummary {
  defaultSports: string[];
  optionalSports: string[];
  defaultSupport: string[];
  optionalSupport: string[];
  unknown: string[];
  totalSports: number;
  totalSupport: number;
  totalSchemas: number;
  totalTools: number;
}

/**
 * Categorize installed schemas and count their tools.
 *
 * Pure: the caller supplies the schemas (from `loadAllSchemas()` in the CLI,
 * from fixtures in tests). Tool counts are always summed from the schemas
 * themselves — never hard-coded.
 */
export function summarizeInstalledSchemas(
  schemas: readonly Pick<SportSchema, "sport" | "tools">[]
): InstalledSchemaSummary {
  const summary: InstalledSchemaSummary = {
    defaultSports: [],
    optionalSports: [],
    defaultSupport: [],
    optionalSupport: [],
    unknown: [],
    totalSports: 0,
    totalSupport: 0,
    totalSchemas: schemas.length,
    totalTools: 0,
  };

  for (const schema of schemas) {
    summary.totalTools += schema.tools?.length ?? 0;
    switch (categorizeSchema(schema.sport)) {
      case "default-sport":
        summary.defaultSports.push(schema.sport);
        break;
      case "optional-sport":
        summary.optionalSports.push(schema.sport);
        break;
      case "default-support":
        summary.defaultSupport.push(schema.sport);
        break;
      case "optional-support":
        summary.optionalSupport.push(schema.sport);
        break;
      default:
        summary.unknown.push(schema.sport);
    }
  }

  summary.totalSports = summary.defaultSports.length + summary.optionalSports.length;
  summary.totalSupport = summary.defaultSupport.length + summary.optionalSupport.length;
  return summary;
}

// ---------------------------------------------------------------------------
// Skill filter — restrict active skills via SPORTSCLAW_SKILLS env var
// ---------------------------------------------------------------------------

/**
 * Parse the SPORTSCLAW_SKILLS env var (comma-separated) into a Set.
 * Returns null when unset → means "all skills active" (no filter).
 *
 * Example: SPORTSCLAW_SKILLS=football,nba,betting → Set(["football","nba","betting"])
 */
function getSkillFilter(): Set<string> | null {
  const raw =
    process.env.SPORTSCLAW_SKILLS ?? process.env.sportsclaw_SKILLS;
  if (raw === undefined) return null; // unset → no filter (all active)
  if (raw.trim() === "") return new Set(); // empty string → no skills
  const skills = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return skills.length > 0 ? new Set(skills) : new Set();
}

// ---------------------------------------------------------------------------
// Installed vs available diffing
// ---------------------------------------------------------------------------

/**
 * Compare schemas on disk against DEFAULT_SKILLS to determine which
 * sports are installed and which are available but not yet installed.
 */
export function getInstalledVsAvailable(): {
  installed: string[];
  available: string[];
} {
  const installed = listSchemas();
  const installedSet = new Set(installed);
  const available = DEFAULT_SKILLS.filter((s) => !installedSet.has(s));
  return { installed, available };
}

// ---------------------------------------------------------------------------
// Schema directory management
// ---------------------------------------------------------------------------

/** Resolve the directory where sport schemas are stored */
export function getSchemaDir(): string {
  const dir =
    process.env.sportsclaw_SCHEMA_DIR ||
    join(homedir(), ".sportsclaw", "schemas");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Fetch schema from Python package
// ---------------------------------------------------------------------------

/**
 * Execute `python3 -m sports_skills <sport> schema` and parse the JSON output.
 *
 * Throws with a descriptive error if the package isn't installed, the sport
 * isn't supported, or the output isn't valid JSON.
 */
export function fetchSportSchema(
  sport: string,
  config?: Partial<sportsclawConfig>
): Promise<SportSchema> {
  const pythonPath = config?.pythonPath ?? "python3";
  const timeout = config?.timeout ?? 30_000;

  return new Promise((resolve, reject) => {
    execFile(
      pythonPath,
      ["-m", "sports_skills", sport, "schema"],
      {
        encoding: "utf-8",
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        env: buildSubprocessEnv(config?.env),
      },
      (error, stdout, stderr) => {
        if (error) {
          const msg = [
            `Failed to fetch schema for "${sport}".`,
            "",
            error.message,
            "",
            "Possible causes:",
            "  1. The sports-skills Python package is not installed.",
            '     → pip install sports-skills',
            `  2. The sport "${sport}" is not supported by the installed version.`,
            "  3. Python 3 is not available at the configured path.",
            `     → Current path: ${pythonPath}`,
          ];
          if (stderr) {
            msg.push("", `stderr: ${stderr.trim()}`);
          }
          reject(new Error(msg.join("\n")));
          return;
        }

        const trimmed = (stdout ?? "").trim();
        if (!trimmed) {
          reject(
            new Error(
              `No schema output for sport "${sport}". ` +
                "The sport may not be supported by the installed sports-skills version."
            )
          );
          return;
        }

        try {
          const schema = JSON.parse(trimmed) as SportSchema;
          if (!schema.sport || !Array.isArray(schema.tools)) {
            reject(
              new Error(
                `Invalid schema format for "${sport}": ` +
                  'response must contain "sport" (string) and "tools" (array) fields.'
              )
            );
            return;
          }
          resolve(schema);
        } catch {
          reject(
            new Error(
              `Invalid JSON in schema output for "${sport}":\n${trimmed.slice(0, 300)}`
            )
          );
        }
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Persist / load schemas
// ---------------------------------------------------------------------------

/** Save a sport schema to disk */
export function saveSchema(schema: SportSchema): void {
  const dir = getSchemaDir();
  const filePath = join(dir, `${schema.sport}.json`);
  writeFileSync(filePath, JSON.stringify(schema, null, 2), "utf-8");
}

/**
 * Load all saved schemas from the schema directory.
 *
 * When the SPORTSCLAW_SKILLS env var is set (comma-separated list),
 * only schemas matching the filter are returned. This enables per-user
 * skill selection in multi-tenant relay deployments.
 */
export interface LoadAllSchemasOptions {
  /** Ignore SPORTSCLAW_SKILLS and load every valid schema installed on disk. */
  installed?: boolean;
}

export function loadAllSchemas(options: LoadAllSchemasOptions = {}): SportSchema[] {
  const dir = getSchemaDir();
  if (!existsSync(dir)) return [];

  const filter = options.installed ? null : getSkillFilter();
  const schemas: SportSchema[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const sport = file.replace(".json", "");
    if (filter && !filter.has(sport)) continue;
    try {
      const content = readFileSync(join(dir, file), "utf-8");
      const schema = JSON.parse(content) as SportSchema;
      if (schema.sport && Array.isArray(schema.tools)) {
        schemas.push(schema);
      }
    } catch {
      // Skip malformed schema files silently
    }
  }
  return schemas;
}

/** Remove a sport schema from disk. Returns true if found and deleted. */
export function removeSchema(sport: string): boolean {
  const dir = getSchemaDir();
  const filePath = join(dir, `${sport}.json`);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
    return true;
  }
  return false;
}

/**
 * List all sport names that have saved schemas.
 * Respects SPORTSCLAW_SKILLS filter when set.
 */
export function listSchemas(): string[] {
  const dir = getSchemaDir();
  if (!existsSync(dir)) return [];
  const filter = getSkillFilter();
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(".json", ""))
    .filter((sport) => !filter || filter.has(sport));
}

// ---------------------------------------------------------------------------
// Auto-install sports-skills Python package
// ---------------------------------------------------------------------------

/**
 * Check if the `sports-skills` Python package is installed. If not,
 * install or repair it automatically via pip.
 *
 * Returns true only when both base package and F1 module are importable.
 * A passing check is remembered (see preflight stamp below), so one-shot runs
 * do not pay for several Python imports before every answer.
 */
export async function ensureSportsSkills(
  config?: Partial<sportsclawConfig>
): Promise<boolean> {
  const pythonPath = config?.pythonPath ?? "python3";
  if (readPreflightStamp(pythonPath)) return true;
  const ok = await ensureSportsSkillsUncached(pythonPath);
  if (ok) writePreflightStamp(pythonPath, {});
  else clearPreflightStamp();
  return ok;
}

async function ensureSportsSkillsUncached(pythonPath: string): Promise<boolean> {

  // Preflight: ensure Python >= 3.10 before attempting any imports
  const pyCheck = checkPythonVersion(pythonPath);
  if (!pyCheck.ok) {
    if (pyCheck.version) {
      console.error(
        `[sportsclaw] Python ${pyCheck.version} is too old. ` +
        `sports-skills requires Python ${MIN_PYTHON_VERSION.major}.${MIN_PYTHON_VERSION.minor}+.`
      );
    } else {
      console.error(
        `[sportsclaw] Python not found at "${pythonPath}". ` +
        `Install Python ${MIN_PYTHON_VERSION.major}.${MIN_PYTHON_VERSION.minor}+ or run: sportsclaw config`
      );
    }
    console.error(
      `[sportsclaw] Upgrade Python and re-run, or set PYTHON_PATH to a valid interpreter.`
    );
    return false;
  }

  const canImportBase = (): boolean => {
    try {
      execFileSync(pythonPath, ["-c", "import sports_skills"], {
        timeout: 10_000,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  };

  const canImportF1 = (): boolean => {
    try {
      execFileSync(
        pythonPath,
        ["-c", "from sports_skills import f1\nimport sys\nsys.exit(0 if f1 is not None else 1)"],
        {
          timeout: 10_000,
          stdio: "pipe",
        }
      );
      return true;
    } catch {
      return false;
    }
  };

  // Importing F1 also imports the base package, so probe the base only on failure.
  let f1Ready = canImportF1();
  let baseReady = f1Ready || canImportBase();

  if (baseReady && f1Ready) {
    return true;
  }

  console.error(`[sportsclaw] Preflight Python interpreter: ${pythonPath}`);

  if (baseReady && !f1Ready) {
    console.error(
      "[sportsclaw] sports-skills is installed but F1 support is unavailable. Attempting repair..."
    );
  } else {
    console.error("[sportsclaw] sports-skills not found. Installing...");
  }

  // With the package present only its F1 extra is missing, so that is what gets
  // installed, at the version already there. An unpinned upgrade cannot add
  // fastf1, and it moves a pinned install to whatever PyPI serves, which then
  // forces a schema rebuild on every start.
  const { target, flags } = sportsSkillsInstallTarget(baseReady ? getInstalledSportsSkillsVersion({ pythonPath }) : null);
  const installAttempts: Array<{ bin: string; args: string[] }> = [
    { bin: pythonPath, args: ["-m", "pip", "install", ...flags, target] },
    { bin: pythonPath, args: ["-m", "pip", "install", ...flags, target, "--break-system-packages"] },
    { bin: pythonPath, args: ["-m", "pip", "install", ...flags, target, "--user"] },
  ];

  // Fallbacks only if python -m pip is unavailable.
  for (const pip of ["pip3", "pip"]) {
    try {
      execFileSync(pip, ["--version"], { timeout: 5_000, stdio: "pipe" });
      installAttempts.push(
        { bin: pip, args: ["install", ...flags, target] },
        { bin: pip, args: ["install", ...flags, target, "--break-system-packages"] },
        { bin: pip, args: ["install", ...flags, target, "--user"] }
      );
      break;
    } catch {
      // try next
    }
  }

  let lastInstallError: unknown;
  try {
    for (const attempt of installAttempts) {
      try {
        execFileSync(attempt.bin, attempt.args, {
          timeout: 120_000,
          stdio: "inherit",
        });
        lastInstallError = undefined;
        break;
      } catch (err) {
        lastInstallError = err;
      }
    }
  } catch (err) {
    lastInstallError = err;
  }

  baseReady = canImportBase();
  f1Ready = baseReady && canImportF1();
  if (baseReady && f1Ready) {
    console.error("[sportsclaw] sports-skills installed successfully.");
    return true;
  }

  console.error(
    `[sportsclaw] Failed to ensure sports-skills with F1 support: ${
      lastInstallError instanceof Error ? lastInstallError.message : lastInstallError
    }`
  );
  console.error(
    `[sportsclaw] Repair command: ${buildSportsSkillsRepairCommand(pythonPath)}`
  );
  console.error(
    `[sportsclaw] If global install is blocked: ${buildSportsSkillsRepairCommand(
      pythonPath,
      true
    )}`
  );
  return false;
}

// ---------------------------------------------------------------------------
// Installed version detection
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Preflight stamp
// ---------------------------------------------------------------------------

/** How long a passing preflight is trusted (SPORTSCLAW_PREFLIGHT_TTL_SECONDS; 0 turns the stamp off). */
const DEFAULT_PREFLIGHT_TTL_SECONDS = 6 * 60 * 60;

interface PreflightStamp {
  pythonPath: string;
  /** Modification times of the interpreter's site-packages: an install or removal changes them. */
  packagesKey: string;
  checkedAt: number;
  version?: string;
}

function preflightTtlMs(): number {
  const raw = process.env.SPORTSCLAW_PREFLIGHT_TTL_SECONDS;
  const seconds = raw === undefined || raw.trim() === "" ? DEFAULT_PREFLIGHT_TTL_SECONDS : Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export function preflightStampPath(): string {
  return join(homedir(), ".sportsclaw", "preflight.json");
}

/**
 * A key that changes when packages are installed into or removed from the
 * interpreter's environment: the mtimes of `<prefix>/lib/python3.*\/site-packages`
 * next to the interpreter. Empty when none is found (the TTL alone applies).
 */
export function sitePackagesKey(pythonPath: string): string {
  try {
    const lib = join(dirname(dirname(pythonPath)), "lib");
    const parts: string[] = [];
    for (const name of readdirSync(lib).sort()) {
      if (!/^python3\.\d+$/.test(name)) continue;
      const site = join(lib, name, "site-packages");
      if (existsSync(site)) parts.push(`${name}:${statSync(site).mtimeMs}`);
    }
    return parts.join(",");
  } catch {
    return "";
  }
}

/** The stamp of a passing preflight for this interpreter, if it is still fresh and its packages unchanged. */
export function readPreflightStamp(pythonPath: string, now: number = Date.now()): PreflightStamp | null {
  const ttl = preflightTtlMs();
  if (ttl === 0) return null;
  try {
    const stamp = JSON.parse(readFileSync(preflightStampPath(), "utf-8")) as Partial<PreflightStamp>;
    if (stamp.pythonPath !== pythonPath || typeof stamp.checkedAt !== "number") return null;
    if (now - stamp.checkedAt < 0 || now - stamp.checkedAt > ttl) return null;
    if (stamp.packagesKey !== sitePackagesKey(pythonPath)) return null;
    return stamp as PreflightStamp;
  } catch {
    return null;
  }
}

function writePreflightStamp(pythonPath: string, fields: { version?: string }, now: number = Date.now()): void {
  if (preflightTtlMs() === 0) return;
  try {
    const prior = readPreflightStamp(pythonPath, now);
    const stamp: PreflightStamp = {
      pythonPath,
      packagesKey: sitePackagesKey(pythonPath),
      checkedAt: prior?.checkedAt ?? now,
      ...(fields.version ?? prior?.version ? { version: fields.version ?? prior?.version } : {}),
    };
    mkdirSync(dirname(preflightStampPath()), { recursive: true });
    const tmp = `${preflightStampPath()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(stamp));
    renameSync(tmp, preflightStampPath());
  } catch {
    // a missing stamp only means the next run checks again
  }
}

/** Forgets the stamp: the next run checks the interpreter again. */
export function clearPreflightStamp(): void {
  try {
    unlinkSync(preflightStampPath());
  } catch {
    // already gone
  }
}

/**
 * The installed sports-skills version, from a fresh preflight stamp when there
 * is one, otherwise read from Python (and kept on the stamp).
 */
export function getInstalledSportsSkillsVersionCached(config?: Partial<sportsclawConfig>): string | null {
  const pythonPath = config?.pythonPath ?? "python3";
  const stamp = readPreflightStamp(pythonPath);
  if (stamp?.version) return stamp.version;
  const version = getInstalledSportsSkillsVersion({ pythonPath });
  if (stamp && version) writePreflightStamp(pythonPath, { version });
  return version;
}

/**
 * Get the installed sports-skills package version by running Python.
 * Returns the version string (e.g., "0.9.6") or null if unavailable.
 */
/**
 * What the install preflight asks pip for. With a version already installed it
 * is that exact version plus the F1 extra, never an upgrade; with none it is
 * the latest release with the extra.
 */
export function sportsSkillsInstallTarget(installedVersion: string | null): { target: string; flags: string[] } {
  return installedVersion
    ? { target: `sports-skills[f1]==${installedVersion}`, flags: [] }
    : { target: "sports-skills[f1]", flags: ["--upgrade"] };
}

export function getInstalledSportsSkillsVersion(
  config?: Partial<sportsclawConfig>
): string | null {
  const pythonPath = config?.pythonPath ?? "python3";
  try {
    const output = execFileSync(
      pythonPath,
      ["-c", SPORTS_SKILLS_VERSION_SCRIPT],
      { timeout: 10_000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    );
    return output.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Get the version stored in cached schemas.
 * Reads the first cached schema that has a version field.
 */
export function getCachedSchemaVersion(): string | null {
  const schemas = loadAllSchemas();
  for (const schema of schemas) {
    if (schema.version) return schema.version;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dynamic discovery — ask sports-skills for its module catalog
// ---------------------------------------------------------------------------

interface SkillCatalog {
  version: string;
  modules: string[];
}

/**
 * Run `python3 -m sports_skills catalog` and return the list of available
 * modules. Returns `null` when the command fails (e.g. older sports-skills
 * versions that don't support `catalog`).
 */
export function discoverAvailableSkills(
  config?: Partial<sportsclawConfig>
): SkillCatalog | null {
  const pythonPath = config?.pythonPath ?? "python3";
  try {
    const output = execFileSync(
      pythonPath,
      ["-m", "sports_skills", "catalog"],
      { timeout: 15_000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    );
    const parsed = JSON.parse(output.trim()) as SkillCatalog;
    if (Array.isArray(parsed.modules) && parsed.modules.length > 0) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Bootstrap default schemas
// ---------------------------------------------------------------------------

/**
 * Fetch and save schemas for all default sports-skills.
 *
 * Attempts dynamic discovery via `catalog` first. Falls back to the
 * hardcoded `DEFAULT_SKILLS` list when discovery is unavailable (e.g.
 * older sports-skills versions).
 *
 * By default, skips skills that already have a schema on disk.
 * Pass `force: true` to re-fetch everything (useful for upgrades).
 *
 * Returns the number of schemas successfully installed (including
 * previously existing ones that were skipped).
 */
export async function bootstrapDefaultSchemas(
  config?: Partial<sportsclawConfig>,
  options?: { verbose?: boolean; force?: boolean; onProgress?: (skill: string, ok: boolean) => void }
): Promise<number> {
  const verbose = options?.verbose ?? false;
  const force = options?.force ?? false;
  const onProgress = options?.onProgress;
  const existing = new Set(listSchemas());

  // Try dynamic discovery, but bootstrap only the default subset. The catalog
  // also advertises optional (and potentially newer unknown) modules that must
  // remain explicit installs rather than being pulled in by `init --all`.
  const catalog = discoverAvailableSkills(config);
  const discovered = catalog ? new Set(catalog.modules) : null;
  const skills: readonly string[] = discovered
    ? DEFAULT_SKILLS.filter((skill) => discovered.has(skill))
    : DEFAULT_SKILLS;

  if (verbose && catalog) {
    console.error(
      `[sportsclaw] discovered ${catalog.modules.length} skills from sports-skills v${catalog.version}`
    );
  }

  // Split into already-installed (skip) and need-to-fetch
  const toFetch: string[] = [];
  let succeeded = 0;

  for (const skill of skills) {
    if (!force && existing.has(skill)) {
      if (verbose) {
        console.error(`[sportsclaw] skip: "${skill}" already installed`);
      }
      succeeded++;
    } else {
      toFetch.push(skill);
    }
  }

  if (toFetch.length === 0) return succeeded;

  if (verbose) {
    console.error(`[sportsclaw] fetching ${toFetch.length} schemas in parallel...`);
  }

  // Fetch all schemas in parallel
  const results = await Promise.allSettled(
    toFetch.map(async (skill) => {
      const schema = await fetchSportSchema(skill, config);
      saveSchema(schema);
      if (verbose) {
        console.error(
          `[sportsclaw] installed: ${skill} (${schema.tools.length} tools)`
        );
      }
      onProgress?.(skill, true);
      return skill;
    })
  );

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      succeeded++;
    } else {
      const skill = toFetch[i];
      console.error(
        `[sportsclaw] warning: could not fetch schema for "${skill}"`
      );
      onProgress?.(skill, false);
    }
  }

  return succeeded;
}

/**
 * Fail-closed guard for a `--all` bootstrap.
 *
 * `bootstrapDefaultSchemas` uses `Promise.allSettled`, so a partial (or empty)
 * install resolves normally with a lower count. The relay image bootstraps with
 * an unguarded `RUN node dist/index.js init --all --verbose`
 * (docker/relay/Dockerfile), so anything short of the full default catalog has
 * to raise instead of being reported as success.
 *
 * Throws unless `count` is exactly `expected` — a non-integer, NaN, negative or
 * over-count value is never treated as complete.
 */
export function assertDefaultBootstrapComplete(
  count: number,
  expected: number = DEFAULT_SKILLS.length
): void {
  const actual =
    Number.isSafeInteger(count) && (count as number) >= 0 ? (count as number) : null;
  if (actual === expected) return;
  const reported = actual === null ? `an invalid count (${String(count)})` : String(actual);
  throw new Error(
    `Default schema bootstrap incomplete: installed ${reported} of ${expected} required default schemas.`
  );
}
