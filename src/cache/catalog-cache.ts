import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ToolCallResult } from "../bridge.js";

/**
 * Disk cache for catalog tools: lists and name lookups that are slow to fetch and
 * change at most when a season rolls over. The relay starts one engine process per
 * question, so the in-memory tool cache never survives to the next one.
 * `football_get_competitions` makes 33 rate-limited ESPN calls (~16 s) and
 * `football_search_team` scans every league (~34 s).
 */
const CATALOG_TOOL = /^[a-z0-9]+_(get_competitions|search_team)$/;
const CATALOG_TTL_MS = 6 * 3_600_000;
const DEFAULT_DIR = join(homedir(), ".sportsclaw", "cache");

/** An empty list may be a transient upstream miss: only a result with rows is worth keeping. */
function hasRows(content: string): boolean {
  try {
    const { data } = JSON.parse(content) as { data?: Record<string, unknown> };
    return Object.values(data ?? {}).some((value) => Array.isArray(value) && value.length > 0);
  } catch {
    return false;
  }
}

export async function withCatalogCache(
  toolName: string,
  input: Record<string, unknown>,
  run: () => Promise<ToolCallResult>,
  dir: string = DEFAULT_DIR,
): Promise<ToolCallResult> {
  if (!CATALOG_TOOL.test(toolName)) return run();
  const key = createHash("sha256").update(JSON.stringify(Object.entries(input).sort())).digest("hex").slice(0, 16);
  const file = join(dir, `${toolName}-${key}.json`);
  try {
    const { mtimeMs } = await stat(file);
    if (Date.now() - mtimeMs < CATALOG_TTL_MS) {
      const cached = JSON.parse(await readFile(file, "utf8")) as { content?: unknown };
      // The file time is when the data was really fetched, as for a memory cache hit.
      if (typeof cached.content === "string") return { content: cached.content, fetchedAt: mtimeMs };
    }
  } catch {
    // No usable entry: fetch below.
  }
  const result = await run();
  if (!result.isError && hasRows(result.content)) {
    try {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ content: result.content }));
      await rename(tmp, file);
    } catch {
      // A cache that cannot be written is just a miss next time.
    }
  }
  return result;
}
