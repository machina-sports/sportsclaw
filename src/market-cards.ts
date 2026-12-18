/**
 * Typed market cards — up to three prediction-market cards per turn, carried
 * beside the answer text, never inside it.
 *
 * Every value on a card is copied by code from a tool result this run really
 * received: the model never writes a price, a volume or a time. The model's
 * only part is choosing which fetched markets to show, by id, through the
 * `cite_markets` output tool. An id that was not fetched in this run is
 * refused, so a card can never describe a market the run did not read.
 *
 * `market-turn-v1` (MarketTurnInput/MarketTurnResult) is the envelope a caller
 * uses to opt one run in: a caller nonce in, and one typed result bound to
 * that nonce out. Without it the engine offers no `cite_markets` tool, records
 * nothing and behaves exactly as before.
 *
 * `readAt` is when the engine received the tool result, not a provider
 * timestamp: the venue API does not supply one in this shape. `checkedAt` on
 * the result is the same kind of time, for the latest Polymarket result the
 * run received. `none_found` is given only when a listing came back empty and
 * nothing else the run read leaves room for doubt (see `readPolymarketResult`).
 *
 * Two venues: Polymarket (`polymarket_*` tools) and Kalshi (`kalshi_*` tools,
 * see `readKalshiResult`). The combined `markets_*` tools list both venues (and
 * others, which are not read) side by side; their Kalshi and Polymarket entries
 * go through the same readers (see `readMarketsResult`). `checkedAt` and
 * `none_found` stay Polymarket only.
 *
 * This module validates the wire and reads tool results. It never fetches,
 * stores, renders or talks to the network.
 */

import { readMachinaSportsEvent } from "./schema/machina-sports.js";
import { tool as defineToolRaw, jsonSchema, type Tool } from "ai";

// Same cast workaround as artifact-output.ts / slip-output.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const defineTool = defineToolRaw as any;

export const MARKET_TURN_CONTRACT = "market-turn-v1";
export const MARKET_CARD_CONTRACT = "market-card-v1";
export const MARKET_OUTPUT_TOOL_NAME = "cite_markets";
export const MAX_MARKET_CARDS = 3;
export const MAX_MARKET_QUESTION_CHARS = 300;
export const MAX_MARKET_OUTCOME_CHARS = 80;
export const MIN_MARKET_OUTCOMES = 2;
export const MAX_MARKET_OUTCOMES = 4;
export const MARKET_VENUES = ["polymarket", "kalshi"] as const;
export const MARKET_STATUSES = ["active", "closed", "inactive"] as const;
export const MARKET_REASON_CODES = ["denied", "none_found"] as const;

/**
 * Combo cards (`combo-card-v1`): an explainer for a multi-leg position built
 * only from markets this run read. The model picks each leg (market id and
 * outcome) and writes a one-line case with the name of its source; every
 * price, question and read time is copied by code, and the combined price is
 * computed by code. A combo is explained, never placed.
 *
 * Opt-in on top of market-turn-v1: a caller adds `combo: "combo-card-v1"` to
 * its MarketTurnInput, and only then does the result carry a `combo` key.
 * A caller that does not ask sees the market-turn-v1 wire exactly as before.
 */
export const COMBO_CARD_CONTRACT = "combo-card-v1";
export const COMBO_OUTPUT_TOOL_NAME = "explain_combo";
export const MIN_COMBO_LEGS = 2;
export const MAX_COMBO_LEGS = 6;
export const MAX_COMBO_CASE_CHARS = 200;
export const MAX_COMBO_SOURCE_CHARS = 60;

/** Distinct markets remembered per run; later reads of a known market still replace it. */
const MAX_REMEMBERED_MARKETS = 400;
const MAX_WALK_NODES = 20_000;
const MAX_WALK_DEPTH = 8;

export type MarketVenue = (typeof MARKET_VENUES)[number];
export type MarketStatus = (typeof MARKET_STATUSES)[number];
export type MarketReasonCode = (typeof MARKET_REASON_CODES)[number];

export interface MarketOutcome {
  name: string;
  /** Venue price as a fraction 0..1 (a price, never a true probability). */
  price: number;
}

export interface MarketCard {
  contract: typeof MARKET_CARD_CONTRACT;
  venue: MarketVenue;
  id: string;
  question: string;
  slug: string;
  /** Slug of the event the market was read under, when the tool result nested it in one. */
  eventSlug: string | null;
  status: MarketStatus;
  outcomes: MarketOutcome[];
  /** Null when the tool result carried none (or a zero that the source also uses for "missing"). */
  volume: number | null;
  liquidity: number | null;
  gameStartTime: string | null;
  /** When the engine received the tool result this card was copied from (UTC, milliseconds). */
  readAt: string;
}

export interface MarketTurnInput {
  contract: typeof MARKET_TURN_CONTRACT;
  /** Opaque caller nonce; echoed by the one result that answers this run. */
  nonce: string;
  /** Opt-in: also offer the combo explainer, and answer with a `combo` key. */
  combo?: typeof COMBO_CARD_CONTRACT;
}

export interface ComboLeg {
  venue: MarketVenue;
  marketId: string;
  /** The market's question, copied from the tool result. */
  question: string;
  /** One of the market's outcome names, as the tool result spelled it. */
  outcome: string;
  /** That outcome's venue price (0..1), copied from the tool result. */
  price: number;
  /** When the engine received the tool result the price was copied from. */
  readAt: string;
  /** Model-written one-line case for this leg. No links. */
  case: string;
  /** Model-written name of the source the case rests on (a provider or outlet name, never a link). */
  source: string;
}

export interface ComboCard {
  contract: typeof COMBO_CARD_CONTRACT;
  legs: ComboLeg[];
  /** Product of the leg prices, rounded to 4 decimals: the combined price only if the legs were independent. */
  combinedPrice: number;
  /** Two or more legs were read under the same event, so they are likely correlated. Computed by code. */
  sharedEvent: boolean;
}

export interface MarketTurnResult {
  contract: typeof MARKET_TURN_CONTRACT;
  nonce: string;
  markets: MarketCard[];
  /**
   * denied: an explicit tool allowlist omits `cite_markets`.
   * none_found: a Polymarket listing came back empty, and no result of the run
   * showed a market or had a shape this module cannot read.
   * Never set with markets.
   */
  reasonCode: MarketReasonCode | null;
  /**
   * When the engine received the latest successful Polymarket result of the
   * run (same clock and format as a card's `readAt`); null when it received
   * none, and always null with `denied`.
   */
  checkedAt: string | null;
  /** Present only when the input asked for combos: the explained combo, or null when none was given. */
  combo?: ComboCard | null;
}

const TURN_KEYS = ["contract", "nonce"] as const;
const RESULT_KEYS = ["contract", "nonce", "markets", "reasonCode", "checkedAt"] as const;
const CARD_KEYS = [
  "contract", "venue", "id", "question", "slug", "eventSlug", "status", "outcomes", "volume", "liquidity", "gameStartTime", "readAt",
] as const;
const OUTCOME_KEYS = ["name", "price"] as const;
const COMBO_TURN_KEYS = ["contract", "nonce", "combo"] as const;
const COMBO_RESULT_KEYS = [...RESULT_KEYS, "combo"] as const;
const COMBO_KEYS = ["contract", "legs", "combinedPrice", "sharedEvent"] as const;
const LEG_KEYS = ["venue", "marketId", "question", "outcome", "price", "readAt", "case", "source"] as const;
/** Model-written combo text never carries a link (or something a client would turn into one). */
const LINKISH = /https?:|www\.|[a-z0-9-]\.(?:com|net|org|io|us|co|app|gg|bet)\b/i;

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
/** Polymarket ids are digits; Kalshi tickers are upper-case words joined by `-`, some with a `.` ("KXHIGHNY-24DEC09-B45.5"). */
const MARKET_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const SLUG = /^[a-z0-9-]{0,200}$/;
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
const amountOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);

/** Exact market-card-v1 validation. Returns a fresh copy, or null. Never throws. */
export function parseMarketCard(value: unknown): MarketCard | null {
  const raw = exactKeys(value, CARD_KEYS);
  if (!raw || raw.contract !== MARKET_CARD_CONTRACT) return null;
  if (!(MARKET_VENUES as readonly unknown[]).includes(raw.venue)) return null;
  if (typeof raw.id !== "string" || !MARKET_ID.test(raw.id)) return null;
  if (!cleanText(raw.question, MAX_MARKET_QUESTION_CHARS)) return null;
  if (typeof raw.slug !== "string" || !SLUG.test(raw.slug)) return null;
  if (raw.eventSlug !== null && (typeof raw.eventSlug !== "string" || raw.eventSlug.length === 0 || !SLUG.test(raw.eventSlug))) return null;
  if (!(MARKET_STATUSES as readonly unknown[]).includes(raw.status)) return null;
  if (!Array.isArray(raw.outcomes) || raw.outcomes.length < MIN_MARKET_OUTCOMES || raw.outcomes.length > MAX_MARKET_OUTCOMES) return null;
  const outcomes: MarketOutcome[] = [];
  for (const item of Array.from(raw.outcomes)) {
    const o = exactKeys(item, OUTCOME_KEYS);
    if (!o || !cleanText(o.name, MAX_MARKET_OUTCOME_CHARS)) return null;
    if (typeof o.price !== "number" || !Number.isFinite(o.price) || o.price < 0 || o.price > 1) return null;
    outcomes.push({ name: o.name, price: o.price });
  }
  if (!amountOrNull(raw.volume) || !amountOrNull(raw.liquidity)) return null;
  if (raw.gameStartTime !== null && (typeof raw.gameStartTime !== "string" || raw.gameStartTime.length === 0 || raw.gameStartTime.length > 40 || CONTROL.test(raw.gameStartTime) || UNPAIRED.test(raw.gameStartTime))) return null;
  if (typeof raw.readAt !== "string" || !READ_AT.test(raw.readAt)) return null;
  return {
    contract: MARKET_CARD_CONTRACT,
    venue: raw.venue as MarketVenue,
    id: raw.id,
    question: raw.question,
    slug: raw.slug,
    eventSlug: raw.eventSlug as string | null,
    status: raw.status as MarketStatus,
    outcomes,
    volume: raw.volume,
    liquidity: raw.liquidity,
    gameStartTime: raw.gameStartTime as string | null,
    readAt: raw.readAt,
  };
}

export function parseMarketTurnInput(value: unknown): MarketTurnInput | null {
  const raw = exactKeys(value, TURN_KEYS) ?? exactKeys(value, COMBO_TURN_KEYS);
  if (!raw || raw.contract !== MARKET_TURN_CONTRACT) return null;
  if (typeof raw.nonce !== "string" || !NONCE.test(raw.nonce)) return null;
  if (Object.hasOwn(raw, "combo")) {
    if (raw.combo !== COMBO_CARD_CONTRACT) return null;
    return { contract: MARKET_TURN_CONTRACT, nonce: raw.nonce, combo: COMBO_CARD_CONTRACT };
  }
  return { contract: MARKET_TURN_CONTRACT, nonce: raw.nonce };
}

const comboText = (v: unknown, max: number): v is string => cleanText(v, max) && !LINKISH.test(v);

/** The combined price of these leg prices, rounded to 4 decimals. */
export function comboPrice(prices: number[]): number {
  return Math.round(prices.reduce((product, price) => product * price, 1) * 10_000) / 10_000;
}

/**
 * Exact combo-card-v1 validation: 2..6 legs on distinct markets, prices in
 * 0..1, no link in the model-written text, and a combined price equal to the
 * product of the leg prices. Returns a fresh copy, or null. Never throws.
 */
export function parseComboCard(value: unknown): ComboCard | null {
  const raw = exactKeys(value, COMBO_KEYS);
  if (!raw || raw.contract !== COMBO_CARD_CONTRACT || typeof raw.sharedEvent !== "boolean") return null;
  if (!Array.isArray(raw.legs) || raw.legs.length < MIN_COMBO_LEGS || raw.legs.length > MAX_COMBO_LEGS) return null;
  const legs: ComboLeg[] = [];
  for (const item of Array.from(raw.legs)) {
    const leg = exactKeys(item, LEG_KEYS);
    if (!leg || !(MARKET_VENUES as readonly unknown[]).includes(leg.venue)) return null;
    if (typeof leg.marketId !== "string" || !MARKET_ID.test(leg.marketId)) return null;
    if (legs.some((l) => l.venue === leg.venue && l.marketId === leg.marketId)) return null;
    if (!cleanText(leg.question, MAX_MARKET_QUESTION_CHARS) || !cleanText(leg.outcome, MAX_MARKET_OUTCOME_CHARS)) return null;
    if (typeof leg.price !== "number" || !Number.isFinite(leg.price) || leg.price < 0 || leg.price > 1) return null;
    if (typeof leg.readAt !== "string" || !READ_AT.test(leg.readAt)) return null;
    if (!comboText(leg.case, MAX_COMBO_CASE_CHARS) || !comboText(leg.source, MAX_COMBO_SOURCE_CHARS)) return null;
    legs.push({
      venue: leg.venue as MarketVenue, marketId: leg.marketId, question: leg.question, outcome: leg.outcome,
      price: leg.price, readAt: leg.readAt, case: leg.case, source: leg.source,
    });
  }
  if (typeof raw.combinedPrice !== "number" || raw.combinedPrice !== comboPrice(legs.map((l) => l.price))) return null;
  return { contract: COMBO_CARD_CONTRACT, legs, combinedPrice: raw.combinedPrice, sharedEvent: raw.sharedEvent };
}

/**
 * Exact result validation against the exact input it must answer. Cards and a
 * reason code never coexist; card ids are unique. Cards and `none_found` need
 * a `checkedAt`; `denied` never has one. Returns a fresh copy, or null. Never
 * throws.
 */
export function parseMarketTurnResult(value: unknown, input: MarketTurnInput): MarketTurnResult | null {
  const turn = parseMarketTurnInput(input);
  const raw = exactKeys(value, turn?.combo ? COMBO_RESULT_KEYS : RESULT_KEYS);
  if (!turn || !raw || raw.contract !== MARKET_TURN_CONTRACT || raw.nonce !== turn.nonce) return null;
  let combo: ComboCard | null = null;
  if (turn.combo && raw.combo !== null) {
    combo = parseComboCard(raw.combo);
    if (!combo || raw.reasonCode === "denied") return null;
  }
  if (raw.reasonCode !== null && !(MARKET_REASON_CODES as readonly unknown[]).includes(raw.reasonCode)) return null;
  if (raw.checkedAt !== null && (typeof raw.checkedAt !== "string" || !READ_AT.test(raw.checkedAt))) return null;
  if (!Array.isArray(raw.markets) || raw.markets.length > MAX_MARKET_CARDS) return null;
  const markets: MarketCard[] = [];
  for (const item of Array.from(raw.markets)) {
    const card = parseMarketCard(item);
    if (!card || markets.some((m) => m.id === card.id)) return null;
    markets.push(card);
  }
  if (markets.length > 0 && (raw.reasonCode !== null || raw.checkedAt === null)) return null;
  if (raw.reasonCode === "denied" && raw.checkedAt !== null) return null;
  if (raw.reasonCode === "none_found" && raw.checkedAt === null) return null;
  return {
    contract: MARKET_TURN_CONTRACT,
    nonce: turn.nonce,
    markets,
    reasonCode: raw.reasonCode as MarketReasonCode | null,
    checkedAt: raw.checkedAt as string | null,
    ...(turn.combo ? { combo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reading tool results
// ---------------------------------------------------------------------------

/** A positive amount, or null. The source writes 0.0 for a missing amount, so zero is not shown as a fact. */
function amount(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** One normalized sports-skills Polymarket market, or null when anything a card needs is absent or out of bounds. Nothing is clipped or defaulted. */
function cardFrom(node: Record<string, unknown>, eventSlug: string | null, readAt: string): MarketCard | null {
  const id = typeof node.id === "number" && Number.isSafeInteger(node.id) ? String(node.id) : node.id;
  if (!Array.isArray(node.outcomes)) return null;
  const outcomes: MarketOutcome[] = [];
  for (const o of node.outcomes) {
    if (!isPlain(o)) return null;
    outcomes.push({ name: o.name as string, price: o.price as number });
  }
  return parseMarketCard({
    contract: MARKET_CARD_CONTRACT,
    venue: "polymarket",
    id,
    question: node.question,
    slug: typeof node.slug === "string" && SLUG.test(node.slug) ? node.slug : "",
    eventSlug,
    status: node.status,
    outcomes,
    volume: amount(node.volume),
    liquidity: amount(node.liquidity),
    gameStartTime: typeof node.game_start_time === "string" && node.game_start_time.length > 0 && node.game_start_time.length <= 40 && !CONTROL.test(node.game_start_time) && !UNPAIRED.test(node.game_start_time)
      ? node.game_start_time
      : null,
    readAt,
  });
}

/**
 * What one Polymarket tool result says about whether a market exists:
 *
 *   - `markets`: at least one market-shaped entry was seen (an object with a
 *     string `question` or an `outcomes` array), complete or not;
 *   - `empty_listing`: the payload is an empty array, or an object whose
 *     `markets` and/or `events` keys are all arrays and all empty;
 *   - `unrecognised`: any other successful result (a price, an order book, a
 *     series or config list, a listing of entries that are not market-shaped,
 *     non-JSON text). It says nothing about whether a market exists;
 *   - `error`: the result reports `status: false`, or came without a usable
 *     receipt time. It is not a successful read at all.
 *
 * The payload is `data` of a sports-skills `{ status: true, data, … }`
 * envelope, or the whole value when there is no such envelope.
 */
export type PolymarketResultKind = "markets" | "empty_listing" | "unrecognised" | "error";

export interface PolymarketRead {
  kind: PolymarketResultKind;
  /** Every complete market of the result, as cards. Empty unless `kind` is `markets`. */
  cards: MarketCard[];
}

const isEmptyListing = (payload: unknown): boolean => {
  if (Array.isArray(payload)) return payload.length === 0;
  if (!isPlain(payload)) return false;
  const lists = ["markets", "events"].filter((key) => Object.hasOwn(payload, key)).map((key) => payload[key]);
  return lists.length > 0 && lists.every((list) => Array.isArray(list) && list.length === 0);
};

/**
 * Reads one sports-skills Polymarket tool result: its complete markets as
 * cards, and what the result says about whether a market exists. A market
 * nested in an event keeps that event's slug. Markets missing a price on any
 * outcome, or anything else a card needs, are skipped (but still count as
 * seen). Never throws.
 */
export function readPolymarketResult(content: string, readAtMs: number): PolymarketRead {
  if (!Number.isFinite(readAtMs)) return { kind: "error", cards: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { kind: "unrecognised", cards: [] };
  }
  if (isPlain(parsed) && parsed.status === false) return { kind: "error", cards: [] };
  const { seen, cards } = walkPolymarket(parsed, new Date(readAtMs).toISOString());
  if (seen) return { kind: "markets", cards };
  const payload = isPlain(parsed) && parsed.status === true && Object.hasOwn(parsed, "data") ? parsed.data : parsed;
  return { kind: isEmptyListing(payload) ? "empty_listing" : "unrecognised", cards: [] };
}

/** The Polymarket markets in one parsed value, and whether any market-shaped entry was seen. */
function walkPolymarket(parsed: unknown, readAt: string): { seen: boolean; cards: MarketCard[] } {
  const found = new Map<string, MarketCard>();
  let visited = 0;
  let seen = false;
  const walk = (node: unknown, eventSlug: string | null, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || ++visited > MAX_WALK_NODES) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, eventSlug, depth + 1);
      return;
    }
    if (!isPlain(node)) return;
    if (typeof node.question === "string" || Array.isArray(node.outcomes)) seen = true;
    if (typeof node.question === "string" && Array.isArray(node.outcomes)) {
      const card = cardFrom(node, eventSlug, readAt);
      if (card) found.set(card.id, card);
      return;
    }
    // An event: its own slug names the page its markets live on.
    const here = Array.isArray(node.markets) && typeof node.slug === "string" && node.slug.length > 0 && SLUG.test(node.slug) ? node.slug : eventSlug;
    for (const value of Object.values(node)) {
      if (value !== null && typeof value === "object") walk(value, here, depth + 1);
    }
  };
  walk(parsed, null, 0);
  return { seen, cards: [...found.values()] };
}

/** Every complete market in one sports-skills Polymarket tool result (see `readPolymarketResult`). Never throws. */
export function harvestPolymarketMarkets(content: string, readAtMs: number): MarketCard[] {
  return readPolymarketResult(content, readAtMs).cards;
}

// ---------------------------------------------------------------------------
// Kalshi
// ---------------------------------------------------------------------------

/** Kalshi statuses, as the card's three. Anything else is not shown. */
const KALSHI_STATUS: Record<string, MarketStatus> = {
  active: "active", open: "active",
  closed: "closed", settled: "closed", determined: "closed", finalized: "closed",
  inactive: "inactive", paused: "inactive", unopened: "inactive", initialized: "inactive",
};

/**
 * The Yes last-trade price of a Kalshi market as a fraction, or null. Kalshi moved from
 * integer cents (`last_price: 40`) to dollar strings (`last_price_dollars: "0.4000"`);
 * the dollar string wins when both are there. Zero is the source's "no trade yet", not a price.
 * A `markets_*` compact record has neither and carries `yes_price` in cents instead: the
 * Yes bid, or the last trade when there is no bid, as sports-skills reports it.
 */
function kalshiYesPrice(node: Record<string, unknown>): number | null {
  const dollars = node.last_price_dollars;
  if (typeof dollars === "string" && /^\d+(\.\d+)?$/.test(dollars)) {
    const v = Number(dollars);
    return v > 0 && v <= 1 ? v : null;
  }
  const cents = Object.hasOwn(node, "last_price") ? node.last_price : node.yes_price;
  return typeof cents === "number" && Number.isFinite(cents) && cents > 0 && cents <= 100 ? cents / 100 : null;
}

/** A positive dollar amount from a Kalshi `*_dollars` string or number, or null. */
function kalshiDollars(v: unknown): number | null {
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) return amount(Number(v));
  return amount(v);
}

const cleanTitle = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 && !CONTROL.test(v) && !UNPAIRED.test(v) ? v.trim() : null;

/**
 * One Kalshi market as a card, or null. A Kalshi market is one binary contract,
 * so a card has two outcomes: Yes at the last trade price, and No at one minus
 * it (Kalshi's own "chance" is that last price). The question is the market's
 * title, after its event's title when the result carries one ("PSG vs
 * Barcelona: PSG wins"). Volume is in contracts, not dollars, so it is never
 * shown; liquidity is shown only from Kalshi's dollar field. Kalshi's occurrence
 * time can be hours after kickoff, so it cannot supply gameStartTime.
 */
function kalshiCardFrom(node: Record<string, unknown>, eventTitle: string | null, eventTicker: string | null, readAt: string): MarketCard | null {
  const ticker = node.ticker;
  if (typeof ticker !== "string" || !MARKET_ID.test(ticker)) return null;
  const yes = kalshiYesPrice(node);
  if (yes === null) return null;
  const title = cleanTitle(node.title) ?? cleanTitle(node.subtitle) ?? cleanTitle(node.yes_sub_title);
  if (!title) return null;
  const event = cleanTitle(node.event_title) ?? eventTitle;
  const question = event && !title.toLowerCase().includes(event.toLowerCase()) ? `${event}: ${title}` : title;
  const status = typeof node.status === "string" ? KALSHI_STATUS[node.status.toLowerCase()] : undefined;
  if (!status) return null;
  const evTicker = typeof node.event_ticker === "string" && node.event_ticker.length > 0 ? node.event_ticker : eventTicker;
  const eventSlug = evTicker && SLUG.test(evTicker.toLowerCase()) ? evTicker.toLowerCase() : null;
  return parseMarketCard({
    contract: MARKET_CARD_CONTRACT,
    venue: "kalshi",
    id: ticker,
    question,
    slug: SLUG.test(ticker.toLowerCase()) ? ticker.toLowerCase() : "",
    eventSlug,
    status,
    // Rounded to the 4 decimals Kalshi quotes in, so 1 - 0.4 is 0.6, not 0.6000000000000001.
    outcomes: [{ name: "Yes", price: yes }, { name: "No", price: Math.round((1 - yes) * 10_000) / 10_000 }],
    volume: null,
    liquidity: kalshiDollars(node.liquidity_dollars),
    gameStartTime: null,
    readAt,
  });
}

/**
 * Every complete market in one sports-skills Kalshi tool result, as cards:
 * `search_markets` (compact records), `get_market`, `get_markets`, `get_event`
 * and `get_todays_events` (events with nested markets). A market without a
 * traded price, a title or a known status is skipped. Never throws.
 */
export function readKalshiResult(content: string, readAtMs: number): MarketCard[] {
  if (!Number.isFinite(readAtMs)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (isPlain(parsed) && parsed.status === false) return [];
  return walkKalshi(parsed, new Date(readAtMs).toISOString());
}

/** The Kalshi markets in one parsed value. */
function walkKalshi(parsed: unknown, readAt: string): MarketCard[] {
  const found = new Map<string, MarketCard>();
  let visited = 0;
  const walk = (node: unknown, eventTitle: string | null, eventTicker: string | null, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || ++visited > MAX_WALK_NODES) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, eventTitle, eventTicker, depth + 1);
      return;
    }
    if (!isPlain(node)) return;
    if (typeof node.ticker === "string" && (Object.hasOwn(node, "last_price") || Object.hasOwn(node, "last_price_dollars") || Object.hasOwn(node, "yes_price"))) {
      const card = kalshiCardFrom(node, eventTitle, eventTicker, readAt);
      if (card) found.set(card.id, card);
      return;
    }
    // An event: its title and ticker name the markets nested in it (or listed beside it, as get_event does).
    const isEvent = typeof node.event_ticker === "string" && !Object.hasOwn(node, "ticker");
    const title = isEvent ? cleanTitle(node.title) ?? eventTitle : eventTitle;
    const ticker = isEvent ? (node.event_ticker as string) : eventTicker;
    // get_event returns { event, markets } side by side: read the event first so its markets get its title.
    const event = isPlain(node.event) && typeof node.event.event_ticker === "string" ? node.event : null;
    const outerTitle = event ? cleanTitle(event.title) ?? title : title;
    const outerTicker = event ? (event.event_ticker as string) : ticker;
    for (const [key, value] of Object.entries(node)) {
      if (value === null || typeof value !== "object") continue;
      if (key === "event") walk(value, title, ticker, depth + 1);
      else walk(value, outerTitle, outerTicker, depth + 1);
    }
  };
  walk(parsed, null, null, 0);
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Combined markets (`markets_*` tools)
// ---------------------------------------------------------------------------

/** Keys under which a sports-skills `markets_*` result lists one venue's entries. Other venues are not read. */
const MARKETS_KALSHI_KEYS = new Set(["kalshi", "kalshi_markets"]);
const MARKETS_POLYMARKET_KEYS = new Set(["polymarket", "polymarket_markets"]);

/**
 * A compact Kalshi event of a `markets_*` result (`{ event_ticker, title, status, markets: [{ ticker, title, yes_price }] }`)
 * as the full market records the Kalshi reader takes: each market keeps its own fields and gets its
 * event's ticker, title and status, which the compact record lists only once on the event.
 */
function kalshiFromMarkets(entry: unknown): unknown {
  if (!isPlain(entry) || entry.source !== "kalshi" || !Array.isArray(entry.markets)) return entry;
  return entry.markets.map((m) =>
    isPlain(m)
      ? { event_ticker: entry.event_ticker, event_title: entry.title, status: entry.status, ...m }
      : m,
  );
}

/**
 * A compact Polymarket record of a `markets_*` result (`{ market_id, title, slug, outcomes: [{ outcome, price }] }`)
 * as the normalized market the Polymarket reader takes. sports-skills builds these records only
 * from active, open markets (its Polymarket search drops the rest), so one without a `status` is active.
 */
function polymarketFromMarkets(entry: unknown): unknown {
  if (!isPlain(entry) || entry.source !== "polymarket" || typeof entry.title !== "string" || !Array.isArray(entry.outcomes)) return entry;
  return {
    id: entry.market_id,
    question: entry.title,
    slug: entry.slug,
    status: Object.hasOwn(entry, "status") ? entry.status : "active",
    outcomes: entry.outcomes.map((o) => (isPlain(o) ? { name: o.outcome, price: o.price } : o)),
    volume: entry.volume,
    liquidity: entry.liquidity,
    game_start_time: entry.game_start_time,
  };
}

/**
 * Every complete Kalshi and Polymarket market in one sports-skills `markets_*` tool result
 * (`get_todays_markets`, `get_sport_markets`, `search_entity`, `compare_odds`, …), as cards.
 * Only the lists under the Kalshi and Polymarket keys are read, each by that venue's reader;
 * the other venues and any derived summary are not. Never throws.
 */
export function readMarketsResult(content: string, readAtMs: number): MarketCard[] {
  if (!Number.isFinite(readAtMs)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (isPlain(parsed) && parsed.status === false) return [];
  const readAt = new Date(readAtMs).toISOString();
  const cards: MarketCard[] = [];
  let visited = 0;
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || ++visited > MAX_WALK_NODES) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isPlain(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value) && MARKETS_KALSHI_KEYS.has(key)) cards.push(...walkKalshi(value.map(kalshiFromMarkets), readAt));
      else if (Array.isArray(value) && MARKETS_POLYMARKET_KEYS.has(key)) cards.push(...walkPolymarket(value.map(polymarketFromMarkets), readAt).cards);
      else if (value !== null && typeof value === "object") walk(value, depth + 1);
    }
  };
  walk(parsed, 0);
  return cards;
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

export interface MarketCardCollector {
  /** The `cite_markets` tool to offer for one run. */
  readonly tool: Tool;
  /** Feed one successful tool result of this run, with the time it was really received. */
  record(toolName: string, content: string, receivedAtMs: number): void;
  /**
   * Forget the model's selection and combo (a retried model call starts clean). What was
   * read stays, because it was really read: the markets, the latest check time
   * and what the results said about whether a market exists.
   */
  reset(): void;
  /** Remember the current selection; calling the returned function restores it. What was read is not part of it. */
  checkpoint(): () => void;
  /** The cited cards, in the order cited, each as last read in this run. */
  finish(): MarketCard[];
  /** The `explain_combo` tool to offer for one run that asked for combos. */
  readonly comboTool: Tool;
  /** The explained combo, each leg priced as last read in this run, or null. */
  finishCombo(): ComboCard | null;
  /**
   * `checkedAt`: receipt time of the latest successful `polymarket_*` result
   * recorded, or null. `noneFound`: an empty listing was recorded, and no
   * recorded result showed a market, had an unrecognised shape or was an error.
   */
  checked(): { checkedAt: string | null; noneFound: boolean };
}

const CITE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["market_ids"],
  properties: {
    market_ids: {
      type: "array",
      minItems: 1,
      maxItems: MAX_MARKET_CARDS,
      items: { type: "string", minLength: 1, maxLength: 64 },
      description: "Ids of Polymarket markets or Kalshi market tickers you fetched in this turn (from a polymarket, kalshi or markets tool), most relevant first.",
    },
  },
} as const;

export const MARKET_TOOL_DESCRIPTION =
  `Show up to ${MAX_MARKET_CARDS} prediction markets (Polymarket or Kalshi) beside your answer as cards. Pass only the ids of markets a polymarket tool returned, or the tickers of markets a kalshi tool returned, in this turn; ` +
  "a markets tool's Kalshi tickers and Polymarket market ids (`market_id`) count too. " +
  "The card's question, prices, volume and read time are copied from that tool result by the app, not from you: you choose the markets, nothing else. " +
  "Calling it again replaces the earlier choice.";

/** Appended to the system prompt of an opted-in run only. */
export function marketPromptSection(): string {
  return [
    "",
    "",
    "## Market cards",
    `When your answer is about specific Polymarket or Kalshi markets you fetched in this turn (with a polymarket, kalshi or markets tool), call \`${MARKET_OUTPUT_TOOL_NAME}\` once with their ids (at most ${MAX_MARKET_CARDS}, most relevant first) before you write the answer.`,
    "The app draws each card from the tool result itself, so the card is extra to your answer, not a replacement: still state every number with its source and read time in the text.",
    "When both venues list the same game, you may show one card from each.",
    "Do not call it for markets you did not fetch, and do not mention the tool or the cards in your answer.",
  ].join("\n");
}

const COMBO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["legs"],
  properties: {
    legs: {
      type: "array",
      minItems: MIN_COMBO_LEGS,
      maxItems: MAX_COMBO_LEGS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["market_id", "outcome", "case", "source"],
        properties: {
          market_id: { type: "string", minLength: 1, maxLength: 64, description: "Id of a Polymarket market or ticker of a Kalshi market you fetched in this turn." },
          outcome: { type: "string", minLength: 1, maxLength: MAX_MARKET_OUTCOME_CHARS, description: "The outcome of that market this leg needs, spelled as the tool result spelled it." },
          case: { type: "string", minLength: 1, maxLength: MAX_COMBO_CASE_CHARS, description: "One plain sentence on why this leg could land or miss, from data you read. No links." },
          source: { type: "string", minLength: 1, maxLength: MAX_COMBO_SOURCE_CHARS, description: "Name of the source the case rests on, e.g. a stats provider or outlet. A name, never a link." },
        },
      },
    },
  },
} as const;

export const COMBO_TOOL_DESCRIPTION =
  `Explain a combo (multi-leg position, ${MIN_COMBO_LEGS} to ${MAX_COMBO_LEGS} legs) as a card beside your answer. Each leg names a market you fetched in this turn, the outcome it needs, a one-sentence case and the name of its source. ` +
  "Prices, questions, read times and the combined price are filled in by the app from the tool results, not by you. " +
  "Every leg must be valid or nothing is shown; the result lists what was refused. Calling it again replaces the earlier combo.";

/** Appended to the system prompt of a run that asked for combos, after the market-card section. */
export function comboPromptSection(): string {
  return [
    "",
    "",
    "## Combo cards",
    `When the user asks about a combo, parlay or other multi-leg position and you fetched a market for every leg in this turn, call \`${COMBO_OUTPUT_TOOL_NAME}\` once before you write the answer.`,
    "Explain the combo; never place it, never call it a lock, and never frame a payout as advice. The combined price assumes the legs are independent: say so, and say when legs from the same game are likely linked.",
    "Each case is one sentence from data you read, with its source named in `source`. Never put a link in a case or a source.",
    "Do not mention the tool or the card in your answer.",
  ].join("\n");
}

export function createMarketCardCollector(): MarketCardCollector {
  const read = new Map<string, MarketCard>();
  let selected: string[] = [];
  type ComboPick = { marketId: string; outcome: string; case: string; source: string };
  let combo: ComboPick[] | null = null;
  let checkedAtMs: number | null = null;
  let sawEmptyListing = false;
  let sawMarket = false;
  let sawUnclear = false;

  const remember = (card: MarketCard): void => {
    if (!read.has(card.id) && read.size >= MAX_REMEMBERED_MARKETS) return;
    // A market read under an event keeps that event's slug when a later read does not know it.
    const prior = read.get(card.id);
    read.set(card.id, card.eventSlug === null && prior?.eventSlug ? { ...card, eventSlug: prior.eventSlug } : card);
  };

  /**
   * One result's cards, taken one event at a time in turn (each event's first market, then each
   * one's second, …), so a listing of many events with hundreds of markets each does not spend
   * the whole budget on its first event. Within an event the result's order is kept.
   */
  const rememberAll = (cards: MarketCard[]): void => {
    const byEvent = new Map<string | null, MarketCard[]>();
    for (const card of cards) {
      const group = byEvent.get(card.eventSlug);
      if (group) group.push(card);
      else byEvent.set(card.eventSlug, [card]);
    }
    const groups = [...byEvent.values()];
    for (let i = 0; groups.some((group) => i < group.length); i++) {
      for (const group of groups) if (i < group.length) remember(group[i]);
    }
  };

  const tool = defineTool({
    description: MARKET_TOOL_DESCRIPTION,
    inputSchema: jsonSchema(CITE_SCHEMA),
    execute: async (args: unknown) => {
      const ids = isPlain(args) && Array.isArray(args.market_ids) ? args.market_ids : [];
      const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string"))].slice(0, MAX_MARKET_CARDS);
      const shown = wanted.filter((id) => read.has(id));
      selected = shown;
      return JSON.stringify({
        shown,
        not_fetched_this_turn: wanted.filter((id) => !read.has(id)),
        note: "Cards are drawn by the app from the tool results. Do not mention them in your answer.",
      });
    },
  }) as Tool;

  const comboTool = defineTool({
    description: COMBO_TOOL_DESCRIPTION,
    inputSchema: jsonSchema(COMBO_SCHEMA),
    execute: async (args: unknown) => {
      const legs = isPlain(args) && Array.isArray(args.legs) ? args.legs : [];
      const picks: ComboPick[] = [];
      const refused: { leg: number; reason: string }[] = [];
      const refuse = (leg: number, reason: string): void => {
        refused.push({ leg, reason });
      };
      legs.slice(0, MAX_COMBO_LEGS + 1).forEach((item, index): void => {
        const leg: Record<string, unknown> = isPlain(item) ? item : {};
        const id = typeof leg.market_id === "string" ? leg.market_id : "";
        const card = read.get(id);
        if (!card) return refuse(index + 1, "market not fetched this turn");
        if (card.status !== "active") return refuse(index + 1, `market is ${card.status}`);
        if (picks.some((p) => p.marketId === id)) return refuse(index + 1, "market already used by another leg");
        const wanted = typeof leg.outcome === "string" ? leg.outcome.trim().toLowerCase() : "";
        const outcome = card.outcomes.find((o) => o.name.trim().toLowerCase() === wanted);
        if (!outcome) return refuse(index + 1, `outcome must be one of: ${card.outcomes.map((o) => o.name).join(", ")}`);
        if (!comboText(leg.case, MAX_COMBO_CASE_CHARS)) return refuse(index + 1, "case must be one short line with no link");
        if (!comboText(leg.source, MAX_COMBO_SOURCE_CHARS)) return refuse(index + 1, "source must be a short name with no link");
        picks.push({ marketId: id, outcome: outcome.name, case: leg.case as string, source: leg.source as string });
      });
      if (legs.length < MIN_COMBO_LEGS || legs.length > MAX_COMBO_LEGS) refused.push({ leg: 0, reason: `a combo needs ${MIN_COMBO_LEGS} to ${MAX_COMBO_LEGS} legs` });
      combo = refused.length === 0 ? picks : null;
      return JSON.stringify({
        shown: combo !== null,
        refused,
        note: combo !== null
          ? "The app draws the combo card from the tool results and computes the combined price. Do not mention the card in your answer."
          : "No combo is shown. Fix the refused legs and call again, or answer without a combo card.",
      });
    },
  }) as Tool;

  const finishCombo = (): ComboCard | null => {
    if (combo === null) return null;
    const legs: ComboLeg[] = [];
    for (const pick of combo) {
      const card = read.get(pick.marketId);
      const outcome = card?.outcomes.find((o) => o.name === pick.outcome);
      if (!card || !outcome || card.status !== "active") return null;
      legs.push({
        venue: card.venue, marketId: card.id, question: card.question, outcome: outcome.name,
        price: outcome.price, readAt: card.readAt, case: pick.case, source: pick.source,
      });
    }
    const events = combo.map((p) => read.get(p.marketId)?.eventSlug).filter((e): e is string => typeof e === "string");
    return parseComboCard({
      contract: COMBO_CARD_CONTRACT, legs, combinedPrice: comboPrice(legs.map((l) => l.price)),
      sharedEvent: new Set(events).size < events.length,
    });
  };

  return {
    tool,
    comboTool,
    finishCombo,
    record: (toolName, content, receivedAtMs) => {
      if (toolName.startsWith("kalshi_")) {
        rememberAll(readKalshiResult(content, receivedAtMs));
        return;
      }
      if (toolName.startsWith("markets_")) {
        // Not a Polymarket check, but it can show a market, so it can block none_found like any other read.
        const cards = readMarketsResult(content, receivedAtMs);
        if (cards.length > 0) sawMarket = true;
        else sawUnclear = true;
        rememberAll(cards);
        return;
      }
      if (!toolName.startsWith("polymarket_")) return;
      const result = readPolymarketResult(content, receivedAtMs);
      if (result.kind === "markets") sawMarket = true;
      else if (result.kind === "empty_listing") sawEmptyListing = true;
      else sawUnclear = true;
      // An error result is not a check; the latest receipt time wins (a cache hit carries its original time).
      if (result.kind !== "error" && (checkedAtMs === null || receivedAtMs > checkedAtMs)) checkedAtMs = receivedAtMs;
      rememberAll(result.cards);
    },
    reset: () => {
      selected = [];
      combo = null;
    },
    checkpoint: () => {
      const saved = [...selected];
      const savedCombo = combo === null ? null : combo.map((p) => ({ ...p }));
      return () => {
        selected = [...saved];
        combo = savedCombo === null ? null : savedCombo.map((p) => ({ ...p }));
      };
    },
    finish: () => selected.flatMap((id) => {
      const card = read.get(id);
      return card ? [{ ...card, outcomes: card.outcomes.map((o) => ({ ...o })) }] : [];
    }),
    checked: () => ({
      checkedAt: checkedAtMs === null ? null : new Date(checkedAtMs).toISOString(),
      noneFound: sawEmptyListing && !sawMarket && !sawUnclear,
    }),
  };
}

/**
 * The one result of an opted-in run. A denied run reports nothing it read.
 * `none_found` needs no cards and a check time; cards always carry a check
 * time no earlier than their own reads.
 */
export function marketTurnResult(input: MarketTurnInput, collector: MarketCardCollector, denied: boolean, comboDenied = false): MarketTurnResult {
  const base = { contract: MARKET_TURN_CONTRACT, nonce: input.nonce } as const;
  // Present only for a caller that asked: everyone else keeps the exact market-turn-v1 shape.
  const withCombo = (result: MarketTurnResult): MarketTurnResult =>
    input.combo ? { ...result, combo: denied || comboDenied ? null : collector.finishCombo() } : result;
  if (denied) return withCombo({ ...base, markets: [], reasonCode: "denied", checkedAt: null });
  const markets = collector.finish();
  const { checkedAt, noneFound } = collector.checked();
  if (markets.length > 0) {
    // Same fixed-width UTC format, so string order is time order.
    const latestRead = markets.reduce((latest, card) => (card.readAt > latest ? card.readAt : latest), markets[0].readAt);
    return withCombo({ ...base, markets, reasonCode: null, checkedAt: checkedAt !== null && checkedAt >= latestRead ? checkedAt : latestRead });
  }
  return withCombo({ ...base, markets: [], reasonCode: noneFound && checkedAt !== null ? "none_found" : null, checkedAt });
}

/** Read an offline sports-skills association. Keep the event and its rights
 * outside the hosted card. A single two-outcome contract has side "market". */
export function readMarketCardEvent(value: unknown, comparison: unknown) {
  const card = parseMarketCard(value);
  if (!card || !isPlain(comparison) || comparison.status !== true || !isPlain(comparison.data)) return;
  const data = comparison.data;
  const source = data.source_market;
  if (!isPlain(source) || source.venue !== card.venue || !isPlain(source.contracts) ||
      typeof data.sport !== "string" || !data.sport || source.sport !== data.sport ||
      typeof source.event_id !== "string" || !source.event_id || !card.eventSlug) return;
  if (card.venue === "kalshi") {
    if (source.event_id.toLowerCase() !== card.eventSlug || !card.id.startsWith(source.event_id + "-")) return;
  } else if (source.event_slug !== card.eventSlug) return;

  const contracts = Object.entries(source.contracts);
  if (contracts.some(([side, id]) => !side.trim() || typeof id !== "string" || !id.trim()) ||
      new Set(Object.values(source.contracts)).size !== contracts.length) return;
  if (data.sport === "ucl" && (source.market_type !== "three_way_moneyline" ||
      source.settlement_period !== "regulation" || !exactKeys(source.contracts, ["home", "draw", "away"]))) return;
  const side = contracts.find(([, id]) => id === card.id)?.[0];
  if (!side || (source.market_id !== undefined && String(source.market_id) !== card.id)) return;

  const event = readMachinaSportsEvent(data);
  const schema = data.machina_sports_schema;
  if (!event || !event.competition || !event.sport || event.sport !== data.sport_key ||
      event.status !== "not_started" || !event.rights.prototypeOnly || event.rights.commercialUse ||
      event.provider.namespace !== data.provider_namespace || !event.provider.namespace.startsWith("sports-skills/") ||
      typeof data.start_time !== "string" || data.start_time !== (event.temporalEvidence?.source_value ?? event.startTime) ||
      !isPlain(schema) || !Array.isArray(schema.provider_ids)) return;
  if (source.espn_event_id !== undefined) {
    if (event.provider.namespace !== "sports-skills/espn" || source.espn_event_id !== data.event_id ||
        source.provider_namespace !== undefined || source.provider_event_id !== undefined) return;
  } else if (source.provider_namespace !== event.provider.namespace || source.provider_event_id !== data.event_id) return;

  for (const [kind, id, providerId] of [
    ["event", event.eventId, data.event_id], ["competition", event.competition.id, data.league],
  ]) {
    const ids = schema.provider_ids.filter(row => isPlain(row) && row.entity_type === kind &&
      row.provider_namespace === event.provider.namespace && (row.machina_id === id || row.provider_id === providerId));
    if (typeof providerId !== "string" || !providerId || ids.length !== 1 || ids[0].machina_id !== id || ids[0].provider_id !== providerId) return;
  }
  if (event.participants.length) {
    if (event.participants.length !== 2 || event.participants[0].id === event.participants[1].id) return;
    for (const role of ["home", "away"]) {
      const team = event.participants.find(p => p.role === role);
      if (!team?.name || team.name !== data[role + "_team"]) return;
    }
  } else if (!event.players || event.players.length < 2 ||
             new Set(event.players.map(p => p.id)).size !== event.players.length) return;
  return { event, side };
}
