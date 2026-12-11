/**
 * Typed stat trend cards: up to two per turn, carried beside the answer text,
 * never inside it. Each card is one player's recent games for one stat (or a
 * sum of up to three stats), optionally against a line, so a client can draw
 * "last 5 / 10 / 20" bars.
 *
 * Every number on a card is copied by code from a game-log tool result this
 * run really received. The model only chooses which player and which stat
 * columns to show, through the `cite_stat_trend` output tool, and may name a
 * line. A line is accepted only when the same number appears in the user's
 * own message or in a prediction-market / odds tool result of this run, and
 * the card says which (`lineSource`). Anything else is refused.
 *
 * Games are taken in date order from one game-log result. A result that was
 * cut with `limit` counts only when it was sorted by date, newest first, so
 * the rows really are the latest games; a log sorted by a stat and cut could
 * hold any games and is never charted.
 *
 * `stat-turn-v1` (StatTurnInput/StatTurnResult) is the envelope a caller uses
 * to opt one run in. Without it the engine offers no `cite_stat_trend` tool
 * and behaves exactly as before.
 *
 * This module validates the wire and reads tool results. It never fetches,
 * stores, renders or talks to the network.
 */

import { tool as defineToolRaw, jsonSchema, type Tool } from "ai";

// Same cast workaround as market-cards.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const defineTool = defineToolRaw as any;

export const STAT_TURN_CONTRACT = "stat-turn-v1";
export const STAT_CARD_CONTRACT = "stat-card-v1";
export const STAT_OUTPUT_TOOL_NAME = "cite_stat_trend";
export const MAX_STAT_CARDS = 2;
export const MIN_STAT_GAMES = 3;
export const MAX_STAT_GAMES = 20;
export const MAX_STAT_KEYS = 3;
export const MAX_PLAYER_CHARS = 80;
export const MAX_STAT_LABEL_CHARS = 40;
export const MAX_STAT_KEY_CHARS = 64;
export const STAT_SOURCES = ["espn", "nba-stats"] as const;
export const LINE_SOURCES = ["question", "market"] as const;

/** Game-log results remembered per run (latest read per player wins). */
const MAX_REMEMBERED_LOGS = 60;
/** Distinct numbers remembered from market results and the question, for checking a line. */
const MAX_LINE_NUMBERS = 20_000;

export type StatSource = (typeof STAT_SOURCES)[number];
export type LineSource = (typeof LINE_SOURCES)[number];

export interface StatGame {
  gameId: string;
  /** YYYY-MM-DD, as the tool result dated the game. */
  date: string;
  /** Opponent abbreviation, when the row carried one. */
  opponent: string | null;
  homeAway: "home" | "away" | null;
  value: number;
}

export interface StatCard {
  contract: typeof STAT_CARD_CONTRACT;
  player: string;
  playerId: string;
  /** Column keys as the tool result named them; the value is their sum. */
  stats: string[];
  statLabel: string;
  line: number | null;
  /** Where the line's number was found: the user's message or a market/odds result of this run. */
  lineSource: LineSource | null;
  /** Oldest first, at most MAX_STAT_GAMES, the latest games of the log. */
  games: StatGame[];
  source: StatSource;
  /** When the engine received the game-log result (UTC, milliseconds). */
  readAt: string;
}

export interface StatTurnInput {
  contract: typeof STAT_TURN_CONTRACT;
  nonce: string;
}

export interface StatTurnResult {
  contract: typeof STAT_TURN_CONTRACT;
  nonce: string;
  cards: StatCard[];
  /** denied: an explicit tool allowlist omits `cite_stat_trend`. Never set with cards. */
  reasonCode: "denied" | null;
}

const TURN_KEYS = ["contract", "nonce"] as const;
const RESULT_KEYS = ["contract", "nonce", "cards", "reasonCode"] as const;
const CARD_KEYS = ["contract", "player", "playerId", "stats", "statLabel", "line", "lineSource", "games", "source", "readAt"] as const;
const GAME_KEYS = ["gameId", "date", "opponent", "homeAway", "value"] as const;

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const PLAYER_ID = /^[A-Za-z0-9_-]{1,32}$/;
const STAT_KEY = /^[A-Za-z0-9_.%+-]{1,64}$/;
const GAME_ID = /^[A-Za-z0-9_-]{1,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPPONENT = /^[A-Za-z0-9 .&'-]{1,16}$/;
const READ_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UNPAIRED = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!isPlain(value)) return null;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(value, k)) ? value : null;
}

const cleanText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL.test(v) && !UNPAIRED.test(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Exact stat-card-v1 validation. Returns a fresh copy, or null. Never throws. */
export function parseStatCard(value: unknown): StatCard | null {
  const raw = exactKeys(value, CARD_KEYS);
  if (!raw || raw.contract !== STAT_CARD_CONTRACT) return null;
  if (!cleanText(raw.player, MAX_PLAYER_CHARS)) return null;
  if (typeof raw.playerId !== "string" || !PLAYER_ID.test(raw.playerId)) return null;
  if (!Array.isArray(raw.stats) || raw.stats.length < 1 || raw.stats.length > MAX_STAT_KEYS) return null;
  if (!raw.stats.every((k) => typeof k === "string" && STAT_KEY.test(k)) || new Set(raw.stats).size !== raw.stats.length) return null;
  if (!cleanText(raw.statLabel, MAX_STAT_LABEL_CHARS)) return null;
  if (raw.line === null) {
    if (raw.lineSource !== null) return null;
  } else {
    if (!finite(raw.line) || raw.line < 0 || raw.line > 10_000) return null;
    if (!(LINE_SOURCES as readonly unknown[]).includes(raw.lineSource)) return null;
  }
  if (!Array.isArray(raw.games) || raw.games.length < MIN_STAT_GAMES || raw.games.length > MAX_STAT_GAMES) return null;
  const games: StatGame[] = [];
  for (const item of Array.from(raw.games)) {
    const g = exactKeys(item, GAME_KEYS);
    if (!g || typeof g.gameId !== "string" || !GAME_ID.test(g.gameId)) return null;
    if (typeof g.date !== "string" || !DATE.test(g.date)) return null;
    if (g.opponent !== null && (typeof g.opponent !== "string" || !OPPONENT.test(g.opponent))) return null;
    if (g.homeAway !== null && g.homeAway !== "home" && g.homeAway !== "away") return null;
    if (!finite(g.value) || g.value < -10_000 || g.value > 10_000) return null;
    if (games.some((x) => x.gameId === g.gameId)) return null;
    const prior = games[games.length - 1];
    if (prior && prior.date > g.date) return null;
    games.push({ gameId: g.gameId, date: g.date, opponent: g.opponent as string | null, homeAway: g.homeAway as StatGame["homeAway"], value: g.value });
  }
  if (!(STAT_SOURCES as readonly unknown[]).includes(raw.source)) return null;
  if (typeof raw.readAt !== "string" || !READ_AT.test(raw.readAt)) return null;
  return {
    contract: STAT_CARD_CONTRACT,
    player: raw.player,
    playerId: raw.playerId,
    stats: [...(raw.stats as string[])],
    statLabel: raw.statLabel,
    line: raw.line as number | null,
    lineSource: raw.lineSource as LineSource | null,
    games,
    source: raw.source as StatSource,
    readAt: raw.readAt,
  };
}

export function parseStatTurnInput(value: unknown): StatTurnInput | null {
  const raw = exactKeys(value, TURN_KEYS);
  if (!raw || raw.contract !== STAT_TURN_CONTRACT) return null;
  if (typeof raw.nonce !== "string" || !NONCE.test(raw.nonce)) return null;
  return { contract: STAT_TURN_CONTRACT, nonce: raw.nonce };
}

/** Exact result validation against the input it must answer. Returns a fresh copy, or null. Never throws. */
export function parseStatTurnResult(value: unknown, input: StatTurnInput): StatTurnResult | null {
  const turn = parseStatTurnInput(input);
  const raw = exactKeys(value, RESULT_KEYS);
  if (!turn || !raw || raw.contract !== STAT_TURN_CONTRACT || raw.nonce !== turn.nonce) return null;
  if (raw.reasonCode !== null && raw.reasonCode !== "denied") return null;
  if (!Array.isArray(raw.cards) || raw.cards.length > MAX_STAT_CARDS) return null;
  const cards: StatCard[] = [];
  for (const item of Array.from(raw.cards)) {
    const card = parseStatCard(item);
    if (!card) return null;
    cards.push(card);
  }
  if (cards.length > 0 && raw.reasonCode !== null) return null;
  return { contract: STAT_TURN_CONTRACT, nonce: turn.nonce, cards, reasonCode: raw.reasonCode as "denied" | null };
}

// ---------------------------------------------------------------------------
// Reading game-log results
// ---------------------------------------------------------------------------

/** sports-skills game-log tools: ESPN's per-sport `get_player_game_log` and NBA.com's `get_nbastats_game_log`. */
export function isGameLogTool(toolName: string): boolean {
  return /_get_player_game_log$/.test(toolName) || toolName === "nba_get_nbastats_game_log";
}

/** Tools whose results may hold a betting line (prediction markets and odds). */
export function isLineTool(toolName: string): boolean {
  return /^(polymarket|kalshi|novig|prophetx|markets|betting)_/.test(toolName) || /odds/.test(toolName);
}

interface LogRow {
  gameId: string;
  date: string;
  opponent: string | null;
  homeAway: "home" | "away" | null;
  /** Flat and nested (`stats`) columns of the row. */
  columns: Record<string, unknown>;
}

export interface GameLogRead {
  playerId: string;
  source: StatSource;
  readAtMs: number;
  /** Oldest first, each a game the player appeared in. */
  rows: LogRow[];
}

const blank = (v: unknown): boolean => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/**
 * Whether the call's arguments leave the rows a true run of the latest games:
 * no `limit`, or a `limit` applied after sorting by date, newest first.
 */
export function rowsAreLatest(args: Record<string, unknown> | undefined): boolean {
  if (!args || blank(args.limit)) return true;
  const sortBy = typeof args.sort_by === "string" ? args.sort_by.trim() : "";
  const descending = args.descending === undefined || args.descending === null || args.descending === true || args.descending === "true";
  return sortBy === "game_date" && descending;
}

/** A stat value as a number: numbers, numeric strings, and the made part of a "made-attempted" pair ("3-7"). */
export function statNumber(v: unknown, key: string): number | null {
  if (finite(v)) return v;
  if (typeof v !== "string") return null;
  const text = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  const pair = /^(\d+)-(\d+)$/.exec(text);
  if (pair && /Made-/.test(key)) return Number(pair[1]);
  return null;
}

/**
 * One game-log tool result: its player and games. Null for an error, a log of
 * several players (a league-wide log), a log cut in a way that may skip games,
 * or anything without a game row. Never throws.
 */
export function readGameLogResult(toolName: string, content: string, readAtMs: number, args?: Record<string, unknown>): GameLogRead | null {
  if (!isGameLogTool(toolName) || !Number.isFinite(readAtMs) || !rowsAreLatest(args)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isPlain(parsed) || parsed.status === false || parsed.error === true) return null;
  const data = parsed.status === true && isPlain(parsed.data) ? parsed.data : parsed;
  if (!isPlain(data) || !Array.isArray(data.games)) return null;
  const top = data.player_id;
  const ids = new Set<string>();
  if (typeof top === "string" || typeof top === "number") ids.add(String(top));
  const rows: LogRow[] = [];
  for (const g of data.games) {
    if (!isPlain(g)) continue;
    if (g.player_id !== undefined && g.player_id !== null) ids.add(String(g.player_id));
    // ESPN lists a soccer match the player sat out on the bench with every stat at 0.
    if (g.empty_stat_line === true) continue;
    const gameId = typeof g.game_id === "number" ? String(g.game_id) : g.game_id;
    if (typeof gameId !== "string" || !GAME_ID.test(gameId)) continue;
    const date = typeof g.game_date === "string" ? g.game_date.slice(0, 10) : "";
    if (!DATE.test(date)) continue;
    const opponent = typeof g.opponent === "string" && OPPONENT.test(g.opponent) ? g.opponent : null;
    const homeAway = g.home_away === "home" || g.home_away === "away" ? g.home_away : null;
    const nested = isPlain(g.stats) ? g.stats : {};
    rows.push({ gameId, date, opponent, homeAway, columns: { ...nested, ...g } });
  }
  if (ids.size !== 1 || rows.length === 0) return null;
  const playerId = [...ids][0];
  if (!PLAYER_ID.test(playerId)) return null;
  const seen = new Set<string>();
  const unique = rows.filter((r) => (seen.has(r.gameId) ? false : (seen.add(r.gameId), true)));
  unique.sort((a, b) => (a.date === b.date ? a.gameId.localeCompare(b.gameId) : a.date < b.date ? -1 : 1));
  return { playerId, source: toolName === "nba_get_nbastats_game_log" ? "nba-stats" : "espn", readAtMs, rows: unique };
}

/** Numbers written in a text ("24.5", "25+", "24,5"), as strings in canonical form. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![\d.])(\d{1,5}(?:[.,]\d{1,3})?)(?![\d])/g)) {
    const n = Number(m[1].replace(",", "."));
    if (Number.isFinite(n)) out.push(String(n));
  }
  return out;
}

/** The latest games of a log for these stat columns (their sum), or null when fewer than MIN_STAT_GAMES have every column. */
export function gamesFor(log: GameLogRead, stats: string[]): StatGame[] | null {
  const games: StatGame[] = [];
  for (const row of log.rows) {
    let sum = 0;
    let ok = true;
    for (const key of stats) {
      const n = statNumber(row.columns[key], key);
      if (n === null) {
        ok = false;
        break;
      }
      sum += n;
    }
    if (ok) games.push({ gameId: row.gameId, date: row.date, opponent: row.opponent, homeAway: row.homeAway, value: Math.round(sum * 1000) / 1000 });
  }
  const latest = games.slice(-MAX_STAT_GAMES);
  return latest.length >= MIN_STAT_GAMES ? latest : null;
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

export interface StatCardCollector {
  readonly tool: Tool;
  /** The user's own message of this run, for checking a line. */
  question(text: string): void;
  /** Feed one successful tool result of this run, with the time it was received and the call's arguments. */
  record(toolName: string, content: string, receivedAtMs: number, args?: Record<string, unknown>): void;
  /** Forget the model's selection (a retried model call starts clean). What was read stays. */
  reset(): void;
  finish(): StatCard[];
}

const CHART_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["player_id", "player", "stats", "stat_label"],
  properties: {
    player_id: { type: "string", minLength: 1, maxLength: 32, description: "The player_id of a game-log result you fetched in this turn." },
    player: { type: "string", minLength: 1, maxLength: MAX_PLAYER_CHARS, description: "The player's name as you write it in the answer." },
    stats: {
      type: "array",
      minItems: 1,
      maxItems: MAX_STAT_KEYS,
      items: { type: "string", minLength: 1, maxLength: MAX_STAT_KEY_CHARS },
      description: "Stat column keys exactly as the game-log rows name them (e.g. points, or pts). Several keys are summed (points + rebounds + assists).",
    },
    stat_label: { type: "string", minLength: 1, maxLength: MAX_STAT_LABEL_CHARS, description: "Short label for the stat, e.g. Points or Pts+Reb+Ast." },
    line: { type: "number", minimum: 0, description: "Optional line, only a number the user wrote or a market/odds tool returned in this turn." },
  },
} as const;

const CITE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["charts"],
  properties: {
    charts: { type: "array", minItems: 1, maxItems: MAX_STAT_CARDS, items: CHART_SCHEMA },
  },
} as const;

export const STAT_TOOL_DESCRIPTION =
  `Show up to ${MAX_STAT_CARDS} recent-games charts (last 5/10/20 games of one stat, against an optional line) beside your answer. ` +
  "Pass the player_id of a game-log result you fetched in this turn and the stat column keys its rows use. " +
  "Every game value and date is copied from that result by the app, not from you. A line must be a number the user wrote or a market/odds tool returned in this turn. " +
  "Calling it again replaces the earlier choice.";

/** Appended to the system prompt of an opted-in run only. */
export function statPromptSection(): string {
  return [
    "",
    "",
    "## Recent-games charts",
    `When your answer is about one player's recent form in a stat (a prop, a line, "how has he been scoring"), and you fetched that player's game log in this turn, call \`${STAT_OUTPUT_TOOL_NAME}\` once before you write the answer.`,
    "Fetch the log without a limit (or sorted by game_date, newest first) so the chart shows the latest games. Pass the line only when the user gave it or a market/odds result in this turn did.",
    "The chart is extra to your answer: still state the numbers in the text. Do not mention the tool or the chart.",
  ].join("\n");
}

export function createStatCardCollector(): StatCardCollector {
  /** Latest qualifying log per player id. */
  const logs = new Map<string, GameLogRead>();
  const questionNumbers = new Set<string>();
  const marketNumbers = new Set<string>();
  let selected: StatCard[] = [];

  const tool = defineTool({
    description: STAT_TOOL_DESCRIPTION,
    inputSchema: jsonSchema(CITE_SCHEMA),
    execute: async (input: unknown) => {
      const charts = isPlain(input) && Array.isArray(input.charts) ? input.charts.slice(0, MAX_STAT_CARDS) : [];
      const shown: StatCard[] = [];
      const refused: Array<{ player_id: unknown; reason: string }> = [];
      for (const c of charts) {
        const refuse = (reason: string) => refused.push({ player_id: isPlain(c) ? c.player_id : null, reason });
        if (!isPlain(c)) { refuse("not an object"); continue; }
        const log = typeof c.player_id === "string" ? logs.get(c.player_id) : undefined;
        if (!log) { refuse("no complete game log for this player_id in this turn"); continue; }
        const stats = Array.isArray(c.stats) ? [...new Set(c.stats.filter((k): k is string => typeof k === "string"))] : [];
        if (stats.length === 0 || stats.length > MAX_STAT_KEYS || !stats.every((k) => STAT_KEY.test(k))) { refuse("invalid stats"); continue; }
        const games = gamesFor(log, stats);
        if (!games) { refuse(`fewer than ${MIN_STAT_GAMES} games have ${stats.join(", ")}`); continue; }
        let line: number | null = null;
        let lineSource: LineSource | null = null;
        if (c.line !== undefined && c.line !== null) {
          const key = finite(c.line) ? String(c.line) : "";
          if (key && questionNumbers.has(key)) lineSource = "question";
          else if (key && marketNumbers.has(key)) lineSource = "market";
          else { refuse("line is not a number the user wrote or a market/odds result returned in this turn"); continue; }
          line = c.line as number;
        }
        const card = parseStatCard({
          contract: STAT_CARD_CONTRACT,
          player: typeof c.player === "string" ? c.player.trim() : c.player,
          playerId: log.playerId,
          stats,
          statLabel: typeof c.stat_label === "string" ? c.stat_label.trim() : c.stat_label,
          line,
          lineSource,
          games,
          source: log.source,
          readAt: new Date(log.readAtMs).toISOString(),
        });
        if (!card) { refuse("invalid chart"); continue; }
        if (shown.some((s) => s.playerId === card.playerId && s.stats.join("+") === card.stats.join("+"))) continue;
        shown.push(card);
      }
      selected = shown;
      return JSON.stringify({
        shown: shown.map((s) => ({ player_id: s.playerId, stats: s.stats, games: s.games.length })),
        refused,
        note: "Charts are drawn by the app from the tool results. Do not mention them in your answer.",
      });
    },
  }) as Tool;

  const addNumbers = (target: Set<string>, text: string) => {
    for (const n of numbersIn(text)) {
      if (target.size >= MAX_LINE_NUMBERS) return;
      target.add(n);
    }
  };

  return {
    tool,
    question: (text) => addNumbers(questionNumbers, text),
    record: (toolName, content, receivedAtMs, args) => {
      if (isLineTool(toolName)) addNumbers(marketNumbers, content);
      const log = readGameLogResult(toolName, content, receivedAtMs, args);
      if (!log) return;
      const prior = logs.get(log.playerId);
      if (!prior && logs.size >= MAX_REMEMBERED_LOGS) return;
      if (!prior || log.readAtMs >= prior.readAtMs) logs.set(log.playerId, log);
    },
    reset: () => {
      selected = [];
    },
    finish: () => selected.map((c) => ({ ...c, stats: [...c.stats], games: c.games.map((g) => ({ ...g })) })),
  };
}

export function statTurnResult(input: StatTurnInput, collector: StatCardCollector, denied: boolean): StatTurnResult {
  const base = { contract: STAT_TURN_CONTRACT, nonce: input.nonce } as const;
  if (denied) return { ...base, cards: [], reasonCode: "denied" };
  return { ...base, cards: collector.finish(), reasonCode: null };
}
