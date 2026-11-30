import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ToolCallResult } from "../bridge.js";

/**
 * Disk cache for slow football lookups. The relay starts one engine process per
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

const DEFAULT_DIR = join(homedir(), ".sportsclaw", "cache");
const OWN_FILE = new RegExp(`^(${Object.keys(RULES).join("|")})-[0-9a-f]{16}\\.json(\\.\\d+\\.tmp)?$`);

/** Delete this cache's own expired entries (and abandoned temp files); never any other file. */
async function pruneExpired(dir: string): Promise<void> {
  const now = Date.now();
  for (const name of await readdir(dir)) {
    const match = OWN_FILE.exec(name);
    if (!match) continue;
    try {
      const { mtimeMs } = await stat(join(dir, name));
      if (now - mtimeMs >= RULES[match[1]].ttlMs) await unlink(join(dir, name));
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
  const rule = RULES[toolName];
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
