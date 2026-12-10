import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ToolCallResult } from "../bridge.js";

/**
 * Disk cache for slow football lookups and, briefly, live boards. The relay starts one engine process per
 * question, so the in-memory tool cache never survives to the next one.
 * sports-skills swallows each league's error and answers without a flag, so a
 * result is kept only when it passes its tool's completeness check.
 */
interface CatalogRule {
  ttlMs: number;
  complete: (data: unknown) => boolean;
}

const nonEmpty = (value: unknown): value is unknown[] => Array.isArray(value) && value.length > 0;

const RULES: Record<string, CatalogRule> = {
  // ~16 s (33 rate-limited ESPN calls). A league whose season lookup failed is listed without `current_season`.
  football_get_competitions: {
    ttlMs: 6 * 3_600_000,
    complete: (data) => {
      const list = (data as { competitions?: unknown } | undefined)?.competitions;
      return nonEmpty(list) && list.every((c) => !!(c as { current_season?: unknown } | null)?.current_season);
    },
  },
  // ~34 s (scans every league). A league that fails is skipped and the answer carries no sign of it,
  // so a hit can be partial: the short TTL bounds how long that can be served.
  football_search_team: {
    ttlMs: 3_600_000,
    complete: (data) => nonEmpty((data as { results?: unknown } | undefined)?.results),
  },
};

/**
 * Scores, schedules and prices: many questions in a row ask for the same board,
 * and each one starts a new process. A short TTL keeps them fresh enough to
 * share. SPORTSCLAW_LIVE_CACHE_SECONDS sets it (default 60, 0 turns it off).
 */
const LIVE_COMMAND =
  /_(get_(live_)?scoreboard|get_(team_|daily_|sport_|season_)?schedule|get_todays_(events|markets)|get_(sports_)?(events|markets)|get_(event|market)|search_markets|get_market_prices?|get_(esports_)?odds|get_standings|get_game_summary|get_price_history)$/;

function liveTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SPORTSCLAW_LIVE_CACHE_SECONDS;
  const seconds = raw === undefined || raw.trim() === "" ? 60 : Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 600) * 1000 : 0;
}

/** Live tools never cache an empty answer: "no games" may only mean the feed was slow. */
const hasData = (data: unknown): boolean =>
  data !== undefined && data !== null && !(Array.isArray(data) && data.length === 0);

export function cacheRuleFor(toolName: string, env: NodeJS.ProcessEnv = process.env): CatalogRule | undefined {
  if (Object.hasOwn(RULES, toolName)) return RULES[toolName];
  if (toolName.startsWith("mcp__") || !LIVE_COMMAND.test(toolName)) return undefined;
  const ttlMs = liveTtlMs(env);
  return ttlMs > 0 ? { ttlMs, complete: hasData } : undefined;
}

const DEFAULT_DIR = join(homedir(), ".sportsclaw", "cache");
const OWN_FILE = /^([a-z0-9_]+)-[0-9a-f]{16}\.json(\.\d+\.tmp)?$/;

/** Delete this cache's own expired entries (and abandoned temp files); never any other file. */
async function pruneExpired(dir: string): Promise<void> {
  const now = Date.now();
  for (const name of await readdir(dir)) {
    const match = OWN_FILE.exec(name);
    if (!match || !(Object.hasOwn(RULES, match[1]) || LIVE_COMMAND.test(match[1]))) continue;
    try {
      const { mtimeMs } = await stat(join(dir, name));
      // A file of a tool with no rule now (live cache turned off) is past any TTL.
      const ttlMs = cacheRuleFor(match[1])?.ttlMs ?? 0;
      if (now - mtimeMs >= ttlMs) await unlink(join(dir, name));
    } catch {
      // Gone already or unreadable: nothing to clean.
    }
  }
}

export async function withCatalogCache(
  toolName: string,
  input: Record<string, unknown>,
  run: () => Promise<ToolCallResult>,
  dir: string = DEFAULT_DIR,
): Promise<ToolCallResult> {
  const rule = cacheRuleFor(toolName);
  if (!rule) return run();
  const key = createHash("sha256").update(JSON.stringify(Object.entries(input).sort())).digest("hex").slice(0, 16);
  const file = join(dir, `${toolName}-${key}.json`);
  try {
    const { mtimeMs } = await stat(file);
    if (Date.now() - mtimeMs < rule.ttlMs) {
      const cached = JSON.parse(await readFile(file, "utf8")) as { content?: unknown };
      // The file time is when the data was really fetched, as for a memory cache hit.
      if (typeof cached.content === "string") return { content: cached.content, fetchedAt: Math.floor(mtimeMs) };
    }
  } catch {
    // No usable entry: fetch below.
  }
  const result = await run();
  if (!result.isError && isComplete(rule, result.content)) {
    try {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ content: result.content }));
      await rename(tmp, file);
      await pruneExpired(dir);
    } catch {
      // A cache that cannot be written is just a miss next time.
    }
  }
  return result;
}

function isComplete(rule: CatalogRule, content: string): boolean {
  try {
    return rule.complete((JSON.parse(content) as { data?: unknown }).data);
  } catch {
    return false;
  }
}
