/**
 * Market cards — `market-turn-v1` on the engine's real path.
 *
 *   - the wire: exact market-card-v1 / turn / result validation (keys, bounds,
 *     controls, surrogates, nonce binding, unique ids, cards XOR reason,
 *     `checkedAt` required with cards and `none_found`, refused with `denied`);
 *   - reading tool results: complete sports-skills Polymarket markets become
 *     cards (alone, nested in an event, in lists); a market missing a price,
 *     an error result and non-JSON yield none; the source's 0.0 for a missing
 *     amount is not shown as a fact; nothing is clipped;
 *   - reading `markets_*` results (real, trimmed sports-skills fixture): only
 *     the Kalshi and Polymarket lists become cards, through the same readers;
 *   - the collector: only `polymarket_*`, `kalshi_*` and `markets_*` results are read, `cite_markets`
 *     selects by id among markets really read in this run, an unknown id is
 *     refused, a later call replaces the choice, reset() forgets the choice
 *     but not what was read, and the read time is the one handed in;
 *   - "none found": `checkedAt` is the latest successful polymarket receipt
 *     time; `none_found` needs an empty listing and is blocked by any market
 *     seen (even an incomplete one), any unrecognised result and any error;
 *   - `ToolRegistry.dispatchToolCall` stamps `fetchedAt` once, so a cache hit
 *     reports the original time;
 *   - `sportsclawEngine.run(prompt, {market, onMarketResult})` with a scripted
 *     AI SDK model: validation before any model work, the tool is offered only
 *     to opted-in runs, an allowlist that omits it denies it, exactly one
 *     result bound to the nonce with cards copied from the tool result, and
 *     legacy runs unchanged.
 *
 * HOME is a fresh temp dir so no real config, schemas, agents or memory load.
 * Any network call fails the run and is counted.
 */

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";

globalThis.AI_SDK_LOG_WARNINGS = false;

const home = mkdtempSync(join(tmpdir(), "sportsclaw-market-"));
const ENV_KEYS = [
  "HOME", "USERPROFILE", "sportsclaw_SCHEMA_DIR", "SPORTSCLAW_SCHEMA_DIR", "SPORTSCLAW_SESSION_DIR",
  "SPORTSCLAW_MEMORY_PROVIDER", "ANTHROPIC_API_KEY", "SPORTSCLAW_AGENTS_DIR", "SPORTSCLAW_SKILLS", "sportsclaw_SKILLS",
  "SPORTSCLAW_ROUTING_PROVIDER", "SPORTSCLAW_ROUTING_DATA_POLICY", "SPORTSCLAW_ROUTING_PUBLIC_DATA_TOOLS", "SPORTSCLAW_SKILL_GUIDES_DIR",
  "SPORTSCLAW_EVIDENCE_VERIFIER", "SPORTSCLAW_EVIDENCE_DATA_POLICY", "SPORTSCLAW_EVIDENCE_PUBLIC_TOOLS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];
process.env.HOME = home;
process.env.USERPROFILE = home;
// Placeholder only: the engine's model is replaced by a scripted one below.
process.env.ANTHROPIC_API_KEY = "synthetic-anthropic-placeholder";

const wire = await import("../dist/market-cards.js");
const { sportsclawEngine } = await import("../dist/engine.js");
const { ToolRegistry } = await import("../dist/tools.js");

let escapedFetches = 0;
let realFetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    escapedFetches += 1;
    throw new Error("network is forbidden in these tests");
  };
});
after(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  assert.equal(escapedFetches, 0, "no network");
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NONCE = "nonce_0123456789abcdef";
const TURN = Object.freeze({ contract: "market-turn-v1", nonce: NONCE });
const READ_MS = Date.UTC(2026, 10, 21, 23, 49, 12, 345);
const READ_AT = "2026-11-21T23:49:12.345Z";
const clone = (value) => structuredClone(value);

/** One market as sports-skills' Polymarket connector normalizes it. */
const skillMarket = (over = {}) => ({
  id: "540123",
  question: "Josh Hart over 7.5 rebounds?",
  description: "Resolves to Over if...",
  slug: "nba-por-nyk-2026-11-21-hart-rebounds",
  status: "active",
  outcomes: [
    { name: "Over", price: 0.5, clob_token_id: "111" },
    { name: "Under", price: 0.5, clob_token_id: "222" },
  ],
  volume: 2756.0,
  volume_24h: 310.5,
  liquidity: 2104.0,
  competitive: 0.9,
  spread: 0.02,
  start_date: "2026-11-20T00:00:00Z",
  end_date: "2026-11-22T06:00:00Z",
  created_at: "2026-11-20T00:00:00Z",
  updated_at: "2026-11-21T23:40:00Z",
  event_id: "9911",
  sports_market_type: "rebounds",
  game_id: "g1",
  game_start_time: "2026-11-22 00:30:00+00",
  accepting_orders: true,
  enable_order_book: true,
  clob_token_ids: ["111", "222"],
  tags: ["NBA"],
  ...over,
});
const ok = (data) => JSON.stringify({ status: true, data, message: "ok" });

const CARD = Object.freeze({
  contract: "market-card-v1",
  venue: "polymarket",
  id: "540123",
  question: "Josh Hart over 7.5 rebounds?",
  slug: "nba-por-nyk-2026-11-21-hart-rebounds",
  eventSlug: null,
  status: "active",
  outcomes: [{ name: "Over", price: 0.5 }, { name: "Under", price: 0.5 }],
  volume: 2756,
  liquidity: 2104,
  gameStartTime: "2026-11-22 00:30:00+00",
  readAt: READ_AT,
});
const RESULT = Object.freeze({ contract: "market-turn-v1", nonce: NONCE, markets: [CARD], reasonCode: null, checkedAt: READ_AT });
const EMPTY = Object.freeze({ ...RESULT, markets: [], checkedAt: null });
const NONE_FOUND = Object.freeze({ ...RESULT, markets: [], reasonCode: "none_found" });
const DENIED = Object.freeze({ ...EMPTY, reasonCode: "denied" });

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

describe("market-card-v1 wire", () => {
  it("accepts exact cards and returns fresh copies", () => {
    const input = clone(CARD);
    const parsed = wire.parseMarketCard(input);
    assert.deepEqual(parsed, CARD);
    assert.notEqual(parsed, input);
    assert.notEqual(parsed.outcomes, input.outcomes);
    assert.ok(wire.parseMarketCard({ ...CARD, slug: "", eventSlug: "nba-por-nyk-2026-11-21", volume: null, liquidity: null, gameStartTime: null }));
    assert.ok(wire.parseMarketCard({ ...CARD, outcomes: [{ name: "A", price: 0 }, { name: "Draw", price: 0.25 }, { name: "B", price: 1 }] }));
  });

  it("refuses anything outside the contract", () => {
    const cases = {
      "wrong contract": { ...CARD, contract: "market-card-v2" },
      "another venue": { ...CARD, venue: "novig" },
      "extra url": { ...CARD, url: "https://polymarket.com/event/x" },
      "missing readAt": (({ readAt, ...rest }) => rest)(CARD),
      "id with a slash": { ...CARD, id: "54/0123" },
      "empty id": { ...CARD, id: "" },
      "numeric id": { ...CARD, id: 540123 },
      "blank question": { ...CARD, question: "  " },
      "question over 300": { ...CARD, question: "q".repeat(301) },
      "control in question": { ...CARD, question: "a\u0000b" },
      "lone surrogate in question": { ...CARD, question: "a\ud800b" },
      "uppercase slug": { ...CARD, slug: "NBA-game" },
      "empty event slug": { ...CARD, eventSlug: "" },
      "unknown status": { ...CARD, status: "resolved" },
      "one outcome": { ...CARD, outcomes: [{ name: "Over", price: 0.5 }] },
      "five outcomes": { ...CARD, outcomes: Array.from({ length: 5 }, (_, i) => ({ name: `o${i}`, price: 0.2 })) },
      "outcome with a token id": { ...CARD, outcomes: [{ name: "Over", price: 0.5, clob_token_id: "1" }, { name: "Under", price: 0.5 }] },
      "price above one": { ...CARD, outcomes: [{ name: "Over", price: 1.01 }, { name: "Under", price: 0.5 }] },
      "price as a string": { ...CARD, outcomes: [{ name: "Over", price: "0.5" }, { name: "Under", price: 0.5 }] },
      "price NaN": { ...CARD, outcomes: [{ name: "Over", price: Number.NaN }, { name: "Under", price: 0.5 }] },
      "outcome name over 80": { ...CARD, outcomes: [{ name: "n".repeat(81), price: 0.5 }, { name: "Under", price: 0.5 }] },
      "negative volume": { ...CARD, volume: -1 },
      "volume as true": { ...CARD, volume: true },
      "infinite liquidity": { ...CARD, liquidity: Number.POSITIVE_INFINITY },
      "empty game start": { ...CARD, gameStartTime: "" },
      "invalid Unicode game start": { ...CARD, gameStartTime: "\ud800" },
      "game start over 40": { ...CARD, gameStartTime: "2".repeat(41) },
      "readAt without milliseconds": { ...CARD, readAt: "2026-11-21T23:49:12Z" },
      "readAt with an offset": { ...CARD, readAt: "2026-11-21T20:49:12.345-03:00" },
    };
    for (const [name, value] of Object.entries(cases)) assert.equal(wire.parseMarketCard(value), null, name);
    for (const value of [null, undefined, "x", 1, [], [CARD]]) assert.equal(wire.parseMarketCard(value), null);
  });
});

describe("market-turn-v1 wire", () => {
  it("validates the input exactly", () => {
    assert.deepEqual(wire.parseMarketTurnInput(clone(TURN)), TURN);
    for (const value of [
      { ...TURN, contract: "artifact-turn-v1" }, { ...TURN, nonce: "short" }, { ...TURN, nonce: "x".repeat(65) },
      { ...TURN, nonce: "has spaces 0123456789" }, { ...TURN, extra: 1 }, { contract: "market-turn-v1" }, null, "x",
    ]) assert.equal(wire.parseMarketTurnInput(value), null);
  });

  it("binds the result to its input and keeps cards and a reason apart", () => {
    assert.deepEqual(wire.parseMarketTurnResult(clone(RESULT), TURN), RESULT);
    for (const valid of [EMPTY, { ...EMPTY, checkedAt: READ_AT }, DENIED, NONE_FOUND]) {
      assert.deepEqual(wire.parseMarketTurnResult(clone(valid), TURN), valid);
    }
    assert.deepEqual(Object.keys(wire.parseMarketTurnResult(clone(RESULT), TURN)), ["contract", "nonce", "markets", "reasonCode", "checkedAt"]);
    const second = { ...CARD, id: "540124" };
    const cases = {
      "another nonce": { ...RESULT, nonce: "nonce_fedcba9876543210" },
      "cards with a reason": { ...RESULT, reasonCode: "denied" },
      "unknown reason": { ...EMPTY, reasonCode: "invalid" },
      "missing checkedAt": (({ checkedAt, ...rest }) => rest)(RESULT),
      "missing checkedAt without cards": (({ checkedAt, ...rest }) => rest)(EMPTY),
      "missing reasonCode": (({ reasonCode, ...rest }) => rest)(RESULT),
      "cards with a null checkedAt": { ...RESULT, checkedAt: null },
      "cards with none_found": { ...RESULT, reasonCode: "none_found" },
      "none_found with a null checkedAt": { ...NONE_FOUND, checkedAt: null },
      "denied with a checkedAt": { ...DENIED, checkedAt: READ_AT },
      "checkedAt without milliseconds": { ...EMPTY, checkedAt: "2026-11-21T23:49:12Z" },
      "checkedAt with an offset": { ...EMPTY, checkedAt: "2026-11-21T20:49:12.345-03:00" },
      "checkedAt with a trailing newline": { ...EMPTY, checkedAt: `${READ_AT}\n` },
      "checkedAt as a number": { ...EMPTY, checkedAt: READ_MS },
      "checkedAt empty": { ...EMPTY, checkedAt: "" },
      "none_found with a bad checkedAt": { ...NONE_FOUND, checkedAt: "today" },
      "cards with a bad checkedAt": { ...RESULT, checkedAt: "today" },
      "four cards": { ...RESULT, markets: [CARD, second, { ...CARD, id: "3" }, { ...CARD, id: "4" }] },
      "the same market twice": { ...RESULT, markets: [CARD, clone(CARD)] },
      "an invalid card": { ...RESULT, markets: [{ ...CARD, venue: "novig" }] },
      "markets not a list": { ...RESULT, markets: CARD },
      "extra text": { ...RESULT, text: "x" },
    };
    for (const [name, value] of Object.entries(cases)) assert.equal(wire.parseMarketTurnResult(value, TURN), null, name);
    assert.equal(wire.parseMarketTurnResult(clone(RESULT), { ...TURN, nonce: "bad" }), null, "an invalid input answers nothing");
  });
});

// ---------------------------------------------------------------------------
// Reading tool results
// ---------------------------------------------------------------------------

describe("reading Polymarket tool results", () => {
  it("copies a complete market, with the read time it was given", () => {
    assert.deepEqual(wire.harvestPolymarketMarkets(ok(skillMarket()), READ_MS), [CARD]);
    // A numeric id from the provider is the same market.
    assert.deepEqual(wire.harvestPolymarketMarkets(ok(skillMarket({ id: 540123 })), READ_MS), [CARD]);
  });

  it("keeps the event's slug for markets nested in it, alone or in a list", () => {
    const event = { id: "9911", title: "Trail Blazers vs. Knicks", slug: "nba-por-nyk-2026-11-21", markets: [skillMarket(), skillMarket({ id: "540124", question: "Knicks to win?", slug: "nba-por-nyk-2026-11-21" })] };
    const one = wire.harvestPolymarketMarkets(ok(event), READ_MS);
    assert.deepEqual(one.map((c) => [c.id, c.eventSlug]), [["540123", "nba-por-nyk-2026-11-21"], ["540124", "nba-por-nyk-2026-11-21"]]);
    const listed = wire.harvestPolymarketMarkets(ok({ events: [event], count: 1 }), READ_MS);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].eventSlug, "nba-por-nyk-2026-11-21");
    assert.deepEqual(wire.harvestPolymarketMarkets(ok({ markets: [skillMarket()], count: 1 }), READ_MS), [CARD], "a bare list of markets has no event");
  });

  it("shows no amount the source did not really report", () => {
    const [card] = wire.harvestPolymarketMarkets(ok(skillMarket({ volume: 0.0, liquidity: 0.0, game_start_time: "" })), READ_MS);
    assert.equal(card.volume, null, "0.0 is also what the source writes for a missing volume");
    assert.equal(card.liquidity, null);
    assert.equal(card.gameStartTime, null);
  });

  it("skips what it cannot copy whole, and never clips", () => {
    const none = (data, why) => assert.deepEqual(wire.harvestPolymarketMarkets(typeof data === "string" ? data : ok(data), READ_MS), [], why);
    none(skillMarket({ outcomes: [{ name: "Over", clob_token_id: "1" }, { name: "Under", price: 0.5 }] }), "an outcome without a price");
    none(skillMarket({ outcomes: [{ name: "Yes", price: 1 }] }), "one outcome");
    none(skillMarket({ question: "q".repeat(301) }), "a question over the bound is not cut to fit");
    none(skillMarket({ status: "resolved" }), "an unknown status");
    none(skillMarket({ id: "" }), "no id");
    none({ id: "1", question: "compact row", slug: "x", status: "active" }, "a compact row without outcomes");
    none(JSON.stringify({ status: false, data: skillMarket(), message: "API error (500)" }), "an error result");
    none("not json", "non-JSON");
    none("[]", "an empty list");
    assert.deepEqual(wire.harvestPolymarketMarkets(ok(skillMarket()), Number.NaN), [], "no read time, no card");
    // An odd slug is dropped, not the market: the slug only builds a link.
    assert.equal(wire.harvestPolymarketMarkets(ok(skillMarket({ slug: "Bad Slug" })), READ_MS)[0].slug, "");
  });
});

describe("what a Polymarket result says about whether a market exists", () => {
  const kind = (content) => wire.readPolymarketResult(typeof content === "string" ? content : ok(content), READ_MS).kind;

  it("recognises an empty listing only in the exact shapes", () => {
    const empty = {
      "a bare empty array": "[]",
      "an enveloped empty array": [],
      "an empty markets list": { markets: [], count: 0 },
      "an empty events list": { events: [], count: 0, offset: 0 },
      "both lists empty": { markets: [], events: [] },
      "an event with no markets": { id: "9911", title: "Trail Blazers vs. Knicks", slug: "nba-por-nyk-2026-11-21", markets: [] },
      "a bare object with an empty markets list": JSON.stringify({ markets: [] }),
    };
    for (const [name, content] of Object.entries(empty)) assert.equal(kind(content), "empty_listing", name);
  });

  it("counts any market-shaped entry as a market seen, complete or not", () => {
    const seen = {
      "a complete market": skillMarket(),
      "a listed market": { markets: [skillMarket()], count: 1 },
      "a market nested in a listed event": { events: [{ slug: "e", markets: [skillMarket()] }], count: 1 },
      "an outcome without a price": skillMarket({ outcomes: [{ name: "Over" }, { name: "Under", price: 0.5 }] }),
      "an unknown status": skillMarket({ status: "resolved" }),
      "a compact row without outcomes": [{ id: "1", question: "compact row", slug: "x", status: "active" }],
      "outcomes without a question": { markets: [{ id: "1", outcomes: [] }] },
    };
    for (const [name, content] of Object.entries(seen)) assert.equal(kind(content), "markets", name);
    assert.deepEqual(wire.readPolymarketResult(ok(skillMarket({ status: "resolved" })), READ_MS).cards, [], "seen, but not a card");
    assert.deepEqual(wire.readPolymarketResult(ok(skillMarket()), READ_MS).cards, [CARD]);
  });

  it("treats everything else as saying nothing", () => {
    const unclear = {
      "a price": { token_id: "111", price: 0.5, side: "buy" },
      "a list of prices": { prices: [], count: 0 },
      "an order book": { bids: [], asks: [], market: "0xabc" },
      "an empty series list": { series: [], count: 0 },
      "a sports config": { sports: [{ sport: "nba" }], count: 1 },
      "a price history": { history: [], count: 0, token_id: "111" },
      "an event list whose events show no market": { events: [{ id: "1", slug: "e", markets: [] }], count: 1 },
      "a list of things that are not markets": [{ id: "1" }],
      "one empty list beside a full one": { markets: [], events: [{ id: "1" }] },
      "markets that is not a list": { markets: null },
      "an empty object": {},
      "null data": null,
      "a number": 3,
      "non-JSON": "not json",
      "a bare string": JSON.stringify("[]"),
    };
    for (const [name, content] of Object.entries(unclear)) assert.equal(kind(content), "unrecognised", name);
    assert.equal(kind(JSON.stringify({ status: false, data: { markets: [] }, message: "API error (500)" })), "error");
    assert.equal(wire.readPolymarketResult(ok({ markets: [] }), Number.NaN).kind, "error", "no receipt time, no check");
  });
});

// ---------------------------------------------------------------------------
// The collector
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Kalshi
// ---------------------------------------------------------------------------

/** One nested Kalshi market as the API returns it now (dollar strings), from sports-skills' UCL fixture. */
const kalshiMarket = (over = {}) => ({
  ticker: "KXUCLGAME-26OCT20PSGBAR-PSG",
  event_ticker: "KXUCLGAME-26OCT20PSGBAR",
  title: "PSG wins",
  yes_sub_title: "PSG",
  status: "active",
  last_price_dollars: "0.4000",
  yes_bid_dollars: "0.3900",
  no_bid_dollars: "0.6000",
  volume_fp: "125000.00",
  occurrence_datetime: "2026-10-20T22:00:00Z",
  ...over,
});
const KALSHI_CARD = Object.freeze({
  contract: "market-card-v1",
  venue: "kalshi",
  id: "KXUCLGAME-26OCT20PSGBAR-PSG",
  question: "PSG vs Barcelona: PSG wins",
  slug: "kxuclgame-26oct20psgbar-psg",
  eventSlug: "kxuclgame-26oct20psgbar",
  status: "active",
  outcomes: [{ name: "Yes", price: 0.4 }, { name: "No", price: 0.6 }],
  volume: null,
  liquidity: null,
  gameStartTime: null,
  readAt: READ_AT,
});
const kalshiEvent = (markets) => ({ event_ticker: "KXUCLGAME-26OCT20PSGBAR", series_ticker: "KXUCLGAME", title: "PSG vs Barcelona", markets });

describe("reading Kalshi tool results", () => {
  it("copies a market nested in get_event, with its event's title, as a Yes/No card", () => {
    assert.deepEqual(wire.readKalshiResult(ok({ event: kalshiEvent([kalshiMarket()]), markets: [] }), READ_MS), [KALSHI_CARD]);
  });

  it("reads get_event's markets listed beside the event, and get_todays_events lists", () => {
    assert.deepEqual(wire.readKalshiResult(ok({ event: kalshiEvent(undefined), markets: [kalshiMarket()] }), READ_MS), [KALSHI_CARD]);
    assert.deepEqual(wire.readKalshiResult(ok({ events: [kalshiEvent([kalshiMarket()])], count: 1, sport: "ucl" }), READ_MS), [KALSHI_CARD]);
  });

  it("reads search_markets' compact records in cents, with event_title", () => {
    const compact = { ticker: "KXUCLGAME-26OCT20PSGBAR-PSG", event_ticker: "KXUCLGAME-26OCT20PSGBAR", title: "PSG wins", subtitle: "", event_title: "PSG vs Barcelona", yes_bid: 39, no_bid: 60, last_price: 40, volume: 125000, status: "active" };
    assert.deepEqual(wire.readKalshiResult(ok({ markets: [compact], count: 1 }), READ_MS), [{ ...KALSHI_CARD, gameStartTime: null }]);
  });

  it("does not repeat an event title the market title already has, and keeps a ticker with a dot", () => {
    const [card] = wire.readKalshiResult(ok(kalshiMarket({ ticker: "KXHIGHNY-24DEC09-B45.5", event_ticker: "KXHIGHNY-24DEC09", title: "Will the high in NYC be 45-46?", event_title: "NYC high" })), READ_MS);
    assert.equal(card.id, "KXHIGHNY-24DEC09-B45.5");
    assert.equal(card.slug, "", "a ticker that is not a slug gives no slug");
    assert.equal(card.question, "NYC high: Will the high in NYC be 45-46?");
    const [same] = wire.readKalshiResult(ok(kalshiMarket({ title: "PSG vs Barcelona: PSG wins" })), READ_MS);
    assert.equal(same.question, "PSG vs Barcelona: PSG wins");
  });

  it("maps Kalshi statuses and shows liquidity only from the dollar field", () => {
    const read = (over) => wire.readKalshiResult(ok(kalshiMarket(over)), READ_MS)[0];
    assert.equal(read({ status: "open" }).status, "active");
    assert.equal(read({ status: "settled" }).status, "closed");
    assert.equal(read({ status: "unopened" }).status, "inactive");
    assert.equal(read({ status: "something-new" }), undefined);
    assert.equal(read({ liquidity_dollars: "1520.50" }).liquidity, 1520.5);
    assert.equal(read({ liquidity: 999 }).liquidity, null);
  });

  it("skips a market with no traded price, no title, or a price out of range", () => {
    const none = (over) => assert.deepEqual(wire.readKalshiResult(ok(kalshiMarket(over)), READ_MS), [], JSON.stringify(over));
    none({ last_price_dollars: "0.0000" });
    none({ last_price_dollars: undefined, last_price: 0 });
    none({ last_price_dollars: "1.5" });
    none({ title: "", subtitle: undefined, yes_sub_title: "" });
    assert.deepEqual(wire.readKalshiResult("not json", READ_MS), []);
    assert.deepEqual(wire.readKalshiResult(JSON.stringify({ status: false, error: "x" }), READ_MS), []);
  });
});

const MARKETS = JSON.parse(readFileSync(new URL("./fixtures/markets-results.json", import.meta.url), "utf8"));
const marketsCards = (tool) => wire.readMarketsResult(JSON.stringify(MARKETS[tool]), READ_MS);
const ids = (cards) => cards.map((card) => card.id);

describe("reading markets_* tool results", () => {
  it("reads get_todays_markets' Kalshi and Polymarket lists, and no other venue", () => {
    const cards = marketsCards("markets_get_todays_markets");
    assert.deepEqual(ids(cards), ["KXNBAGAME-26DEC18OKCCHA-OKC", "KXNBAGAME-26DEC18OKCCHA-CHA", "7570980", "7887268"]);
    assert.deepEqual(cards[0], {
      contract: "market-card-v1",
      venue: "kalshi",
      id: "KXNBAGAME-26DEC18OKCCHA-OKC",
      question: "Oklahoma City vs Charlotte: Oklahoma City wins",
      slug: "kxnbagame-26dec18okccha-okc",
      eventSlug: "kxnbagame-26dec18okccha",
      status: "active",
      outcomes: [{ name: "Yes", price: 0.6 }, { name: "No", price: 0.4 }],
      volume: null,
      liquidity: null,
      gameStartTime: null,
      readAt: READ_AT,
    });
    assert.deepEqual(cards[2], {
      contract: "market-card-v1",
      venue: "polymarket",
      id: "7570980",
      question: "Thunder vs. Hornets",
      slug: "nba-okc-cha-2026-12-18",
      eventSlug: null,
      status: "active",
      outcomes: [{ name: "Thunder", price: 0.605 }, { name: "Hornets", price: 0.395 }],
      volume: 122563.964347,
      liquidity: null,
      gameStartTime: "2026-12-19 00:00:00+00",
      readAt: READ_AT,
    });
  });

  it("reads compare_odds' Kalshi and Polymarket lists, not its other venues or quotes", () => {
    const cards = marketsCards("markets_compare_odds");
    assert.deepEqual(ids(cards), ["KXNBAGAME-26DEC18OKCCHA-OKC", "KXNBAGAME-26DEC18OKCCHA-CHA", "7570980", "7887268"]);
    assert.ok(cards.every((card) => card.venue === "kalshi" || card.venue === "polymarket"));
  });

  it("reads search_entity's grouped Kalshi events and Polymarket records, skipping a zero price", () => {
    const cards = marketsCards("markets_search_entity");
    assert.deepEqual(ids(cards), ["KXNBA-27-BOS", "7571024", "7885663"], "KXNBA-27-ATL has a zero Yes price");
    assert.equal(cards[0].question, "2027 Pro Basketball Champion: Will Boston win the 2027 Pro Basketball Finals?");
    assert.deepEqual(cards[0].outcomes, [{ name: "Yes", price: 0.1 }, { name: "No", price: 0.9 }]);
  });

  it("reads get_sport_markets' full records with the venue readers as they are", () => {
    const cards = marketsCards("markets_get_sport_markets");
    assert.deepEqual(ids(cards), ["KXNBA-27-ATL", "KXNBA-27-BOS", "7488582", "7488596"]);
    assert.deepEqual(cards[0].outcomes, [{ name: "Yes", price: 0.01 }, { name: "No", price: 0.99 }], "the last trade, not the bid");
  });

  it("keeps a status a compact record states, and reads nothing from an error or non-JSON", () => {
    const closed = structuredClone(MARKETS.markets_search_entity);
    closed.data.polymarket[0].status = "closed";
    closed.data.kalshi[0].status = "settled";
    const cards = wire.readMarketsResult(JSON.stringify(closed), READ_MS);
    assert.deepEqual(cards.map((card) => card.status), ["closed", "closed", "active"]);
    assert.deepEqual(wire.readMarketsResult(JSON.stringify({ status: false, error: "x" }), READ_MS), []);
    assert.deepEqual(wire.readMarketsResult("not json", READ_MS), []);
    assert.deepEqual(wire.readMarketsResult(JSON.stringify(MARKETS.markets_compare_odds), Number.NaN), []);
  });
});

describe("market card collector", () => {
  const cite = (collector, ids) => collector.tool.execute({ market_ids: ids }, { toolCallId: "c", messages: [] }).then(JSON.parse);

  it("reads the SDK golf field and rejects conflicting competition or athlete identities", () => {
    const context = JSON.parse(readFileSync(new URL("./fixtures/machina-sports-schema/golf-market.json", import.meta.url), "utf8"));
    const card = { ...CARD, id: "540", eventSlug: "fixture-12", slug: "fixture-12", gameStartTime: null,
      question: "Will Player 1 win?" };
    const { event, side } = wire.readMarketCardEvent(card, context);
    assert.equal(side, "market");
    assert.equal(event.sport, "golf");
    assert.deepEqual(event.participants, []);
    assert.deepEqual(event.players.map(player => player.name), ["Player 1", "Player 2", "Player 3"]);
    for (const mutate of [
      d => { d.league = "lpga"; },
      d => { d.machina_sports_schema.rights.commercial_use = true; },
      d => { d.machina_sports_schema.event_view.status = "closed"; },
      d => { d.source_market.provider_namespace = "sports-skills/other"; },
      d => { d.source_market.provider_event_id = "13"; },
      d => { d.source_market.market_id = "541"; },
      d => { d.sport_key = "tennis"; },
      d => { d.machina_sports_schema.event_view.players.pop(); d.machina_sports_schema.event_view.players.pop(); },
      d => { d.machina_sports_schema.event_view.players[0].id = d.machina_sports_schema.event_view.event_id; },
      d => { d.machina_sports_schema.event_view.players[1].id = event.players[0].id; },
    ]) {
      const mismatch = structuredClone(context);
      mutate(mismatch.data);
      assert.equal(wire.readMarketCardEvent(card, mismatch), undefined);
    }
  });

  it("joins the exact contract to the Machina event without changing the card", () => {
    const comparison = JSON.parse(readFileSync(new URL("./fixtures/machina-sports-schema/kalshi-canonical.json", import.meta.url), "utf8"));
    const { result } = JSON.parse(readFileSync(new URL("./fixtures/kalshi-turn-v1.json", import.meta.url), "utf8"));
    const card = structuredClone(result.markets[0]);
    const { event, side } = wire.readMarketCardEvent(card, comparison);
    assert.equal(side, "home");
    assert.equal(event.eventId, comparison.data.machina_sports_schema.event_view.event_id);
    assert.equal(event.temporalEvidence.source_value, "2026-10-20T19:00Z");
    assert.equal(event.rights.prototypeOnly, true);
    assert.equal(event.rights.commercialUse, false);
    assert.deepEqual(card, result.markets[0]);

    const poly = structuredClone(comparison);
    const eventSlug = "ucl-psg-fcb-2026-10-20";
    poly.data.source_market = {
      sport: "ucl", venue: "polymarket", event_id: "1149399", event_slug: eventSlug,
      espn_event_id: "401915399", market_type: "three_way_moneyline", settlement_period: "regulation",
      contracts: { home: "5409678", draw: "5409679", away: "5409680" },
    };
    const draw = { ...CARD, id: "5409679", eventSlug, question: "Will the match end in a draw?", gameStartTime: null };
    assert.deepEqual(wire.readMarketCardEvent(draw, poly), { event, side: "draw" });
    for (const mutate of [
      d => { d.event_id = d.source_market.espn_event_id = "401915403"; },
      d => { d.source_market.contracts.home = "OTHER"; },
      d => { d.source_market.contracts.draw = card.id; },
      d => { d.source_market.venue = "polymarket"; },
      d => { d.source_market.event_id = "OTHER"; },
      d => { d.home_team = d.away_team; },
      d => { d.start_time = "2026-10-20T22:00Z"; },
      d => { delete d.machina_sports_schema.rights; },
      d => { d.machina_sports_schema.schema_version = "unknown"; },
    ]) {
      const mismatch = structuredClone(comparison);
      mutate(mismatch.data);
      assert.equal(wire.readMarketCardEvent(card, mismatch), undefined);
    }
  });

  it("replays the sports-skills response into the exact hosted turn", async () => {
    const { toolResult, turn, result } = JSON.parse(readFileSync(new URL("./fixtures/kalshi-turn-v1.json", import.meta.url), "utf8"));
    const collector = wire.createMarketCardCollector();
    collector.record("kalshi_get_market", JSON.stringify(toolResult), Date.parse(result.checkedAt));
    const reply = await cite(collector, [toolResult.data.ticker, "KX-UNSEEN"]);
    assert.deepEqual(reply.not_fetched_this_turn, ["KX-UNSEEN"]);
    assert.deepEqual(wire.marketTurnResult(turn, collector, false), result);
  });

  it("shows only markets a polymarket tool really returned in this run", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_market_details", ok(skillMarket()), READ_MS);
    collector.record("kalshi_get_market", ok(skillMarket({ id: "777" })), READ_MS);
    collector.record("nba_get_scores", ok(skillMarket({ id: "888" })), READ_MS);
    assert.deepEqual(collector.finish(), [], "nothing is shown until cited");

    const reply = await cite(collector, ["540123", "777", "does-not-exist"]);
    assert.deepEqual(reply.shown, ["540123"]);
    assert.deepEqual(reply.not_fetched_this_turn, ["777", "does-not-exist"]);
    assert.deepEqual(collector.finish(), [CARD]);
    // The caller gets copies.
    collector.finish()[0].outcomes[0].price = 0.99;
    assert.deepEqual(collector.finish(), [CARD]);
  });

  it("shows Kalshi markets a kalshi tool returned, beside Polymarket ones", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_market_details", ok(skillMarket()), READ_MS);
    collector.record("kalshi_get_event", ok({ event: kalshiEvent([kalshiMarket()]), markets: [] }), READ_MS);
    collector.record("polymarket_get_event", ok({ event: kalshiEvent([kalshiMarket({ ticker: "KX-OTHER" })]) }), READ_MS);
    const reply = await cite(collector, ["KXUCLGAME-26OCT20PSGBAR-PSG", "540123", "KX-OTHER"]);
    assert.deepEqual(reply.shown, ["KXUCLGAME-26OCT20PSGBAR-PSG", "540123"]);
    assert.deepEqual(collector.finish(), [KALSHI_CARD, CARD]);
    assert.equal(collector.checked().checkedAt, READ_AT, "the Polymarket check time is unchanged by Kalshi");
  });

  it("shows Kalshi and Polymarket markets a markets tool returned, and refuses other venues' ids", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("markets_get_todays_markets", JSON.stringify(MARKETS.markets_get_todays_markets), READ_MS);
    const reply = await cite(collector, ["7570980", "KXNBAGAME-26DEC18OKCCHA-OKC", "NBA-2612190000-OKC-CHA-M"]);
    assert.deepEqual(reply.shown, ["7570980", "KXNBAGAME-26DEC18OKCCHA-OKC"]);
    assert.deepEqual(reply.not_fetched_this_turn, ["NBA-2612190000-OKC-CHA-M"], "a Gemini ticker is never a card");
    assert.deepEqual(collector.finish().map((card) => card.venue), ["polymarket", "kalshi"]);
    assert.equal(collector.checked().checkedAt, null, "a markets result is not a Polymarket check");
  });

  it("remembers every event of a large listing, not only the first", async () => {
    const event = (n) => ({
      slug: `game-${n}`,
      markets: Array.from({ length: 300 }, (_, i) => skillMarket({ id: String(n * 1000 + i), slug: `game-${n}-m${i}` })),
    });
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_todays_events", ok({ events: [event(1), event(2), event(3)] }), READ_MS);
    const reply = await cite(collector, ["1000", "2000", "3000"]);
    assert.deepEqual(reply.shown, ["1000", "2000", "3000"], "each event's first market is kept");
    assert.deepEqual(collector.finish().map((card) => card.eventSlug), ["game-1", "game-2", "game-3"]);
  });

  it("keeps the order cited, at most three, and lets a later call replace the choice", async () => {
    const collector = wire.createMarketCardCollector();
    for (const id of ["1", "2", "3", "4"]) collector.record("polymarket_search_markets", ok(skillMarket({ id })), READ_MS);
    assert.deepEqual((await cite(collector, ["4", "2", "4", "1", "3"])).shown, ["4", "2", "1"]);
    assert.deepEqual(collector.finish().map((c) => c.id), ["4", "2", "1"]);
    await cite(collector, ["3"]);
    assert.deepEqual(collector.finish().map((c) => c.id), ["3"]);
    await cite(collector, ["nope"]);
    assert.deepEqual(collector.finish(), [], "a call naming nothing fetched shows nothing");
  });

  it("uses the latest read of a market, and keeps an event slug a later read lacks", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_event_details", ok({ id: "9911", slug: "nba-por-nyk-2026-11-21", markets: [skillMarket()] }), READ_MS);
    const moved = skillMarket({ outcomes: [{ name: "Over", price: 0.62 }, { name: "Under", price: 0.38 }] });
    collector.record("polymarket_get_market_details", ok(moved), READ_MS + 60_000);
    await cite(collector, ["540123"]);
    const [card] = collector.finish();
    assert.deepEqual(card.outcomes, [{ name: "Over", price: 0.62 }, { name: "Under", price: 0.38 }]);
    assert.equal(card.readAt, "2026-11-21T23:50:12.345Z");
    assert.equal(card.eventSlug, "nba-por-nyk-2026-11-21");
  });

  it("reset forgets the choice, not what was read; a checkpoint restores a choice", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_market_details", ok(skillMarket()), READ_MS);
    await cite(collector, ["540123"]);
    const restore = collector.checkpoint();
    collector.reset();
    assert.deepEqual(collector.finish(), []);
    assert.deepEqual((await cite(collector, ["540123"])).shown, ["540123"], "still known after reset");
    collector.reset();
    restore();
    assert.deepEqual(collector.finish(), [CARD]);
  });
});

describe("checkedAt and none_found", () => {
  const EMPTY_LISTING = ok({ markets: [], count: 0 });
  const PRICE = ok({ token_id: "111", price: 0.5 });
  const FAILED = JSON.stringify({ status: false, data: null, message: "API error (500)" });
  const LATER_AT = "2026-11-21T23:50:12.345Z";
  const collect = (...records) => {
    const collector = wire.createMarketCardCollector();
    for (const [name, content, ms] of records) collector.record(name, content, ms ?? READ_MS);
    return collector;
  };
  const turn = (collector, denied = false) => wire.marketTurnResult(TURN, collector, denied);
  /** Every result the engine can build must pass its own parser. */
  const valid = (result) => {
    assert.deepEqual(wire.parseMarketTurnResult(clone(result), TURN), result);
    return result;
  };

  it("has no check time when no polymarket result was recorded", () => {
    assert.deepEqual(valid(turn(collect())), EMPTY);
    assert.deepEqual(valid(turn(collect(["kalshi_get_markets", EMPTY_LISTING], ["nba_get_scores", "[]"]))), EMPTY, "other tools are not checks");
    assert.deepEqual(valid(turn(collect(["polymarket_search_markets", FAILED]))), EMPTY, "an error result is not a check");
    assert.deepEqual(valid(turn(collect(["polymarket_search_markets", EMPTY_LISTING, Number.NaN]))), EMPTY, "no receipt time, no check");
  });

  it("reports none_found for an empty listing and nothing else in doubt", () => {
    assert.deepEqual(valid(turn(collect(["polymarket_search_markets", EMPTY_LISTING]))), NONE_FOUND);
    assert.deepEqual(valid(turn(collect(["polymarket_get_sports_events", ok({ events: [], count: 0 })], ["polymarket_search_markets", "[]", READ_MS + 60_000]))),
      { ...NONE_FOUND, checkedAt: LATER_AT }, "two empty listings; the later receipt time");
  });

  it("uses the latest receipt time, whatever the order recorded", () => {
    // A cache hit recorded later still carries its original, earlier time.
    const collector = collect(["polymarket_search_markets", EMPTY_LISTING, READ_MS + 60_000], ["polymarket_get_sports_markets", EMPTY_LISTING, READ_MS]);
    assert.equal(turn(collector).checkedAt, LATER_AT);
  });

  it("is blocked by any market seen, even one that could not become a card", () => {
    const incomplete = ok({ markets: [skillMarket({ status: "resolved" })], count: 1 });
    for (const [name, records] of Object.entries({
      "a complete market after": [["polymarket_search_markets", EMPTY_LISTING], ["polymarket_get_market_details", ok(skillMarket())]],
      "a complete market before": [["polymarket_get_market_details", ok(skillMarket())], ["polymarket_search_markets", EMPTY_LISTING]],
      "an incomplete market": [["polymarket_search_markets", EMPTY_LISTING], ["polymarket_get_sports_markets", incomplete]],
      "a compact row": [["polymarket_search_markets", ok([{ id: "1", question: "compact row" }])], ["polymarket_search_markets", EMPTY_LISTING]],
    })) {
      assert.deepEqual(valid(turn(collect(...records))), { ...EMPTY, checkedAt: READ_AT }, name);
    }
  });

  it("is blocked by any result that says nothing about markets", () => {
    for (const [name, other] of Object.entries({
      "a price": PRICE,
      "an order book": ok({ bids: [], asks: [] }),
      "an empty series list": ok({ series: [], count: 0 }),
      "events without markets": ok({ events: [{ id: "1", slug: "e", markets: [] }], count: 1 }),
      "non-JSON": "rate limited, try later",
      "an error result": FAILED,
    })) {
      assert.deepEqual(valid(turn(collect(["polymarket_search_markets", EMPTY_LISTING], ["polymarket_other", other]))), { ...EMPTY, checkedAt: READ_AT }, `${name} after`);
      assert.deepEqual(valid(turn(collect(["polymarket_other", other], ["polymarket_search_markets", EMPTY_LISTING]))), { ...EMPTY, checkedAt: READ_AT }, `${name} before`);
    }
    assert.deepEqual(valid(turn(collect(["polymarket_get_market_prices", PRICE]))), { ...EMPTY, checkedAt: READ_AT }, "a price alone is a check, not an answer");
    // A result from another venue's tool is not read at all, so it cannot block either.
    assert.deepEqual(valid(turn(collect(["polymarket_search_markets", EMPTY_LISTING], ["kalshi_get_market", ok(skillMarket())]))), NONE_FOUND);
  });

  it("gives cards a check time no earlier than their reads, and never a reason", async () => {
    const collector = collect(["polymarket_get_market_details", ok(skillMarket())], ["polymarket_get_market_prices", PRICE, READ_MS + 60_000]);
    await collector.tool.execute({ market_ids: ["540123"] }, { toolCallId: "c", messages: [] });
    assert.deepEqual(valid(turn(collector)), { ...RESULT, checkedAt: LATER_AT });
    assert.equal(turn(collector).markets[0].readAt, READ_AT, "the card keeps its own read time");
  });

  it("reports nothing it read when denied", async () => {
    const collector = collect(["polymarket_get_market_details", ok(skillMarket())]);
    await collector.tool.execute({ market_ids: ["540123"] }, { toolCallId: "c", messages: [] });
    assert.deepEqual(valid(turn(collector, true)), DENIED);
    assert.deepEqual(valid(turn(collect(["polymarket_search_markets", EMPTY_LISTING]), true)), DENIED);
  });

  it("keeps what was read across reset and checkpoint, like the markets themselves", () => {
    const collector = collect(["polymarket_search_markets", EMPTY_LISTING]);
    const restore = collector.checkpoint();
    collector.reset();
    assert.deepEqual(collector.checked(), { checkedAt: READ_AT, noneFound: true }, "a retried model call does not unread a result");
    collector.record("polymarket_get_market_prices", PRICE, READ_MS + 60_000);
    restore();
    assert.deepEqual(collector.checked(), { checkedAt: LATER_AT, noneFound: false }, "restoring a choice does not unread one either");
    collector.reset();
    assert.deepEqual(valid(turn(collector)), { ...EMPTY, checkedAt: LATER_AT });
  });
});

// ---------------------------------------------------------------------------
// The registry's read time
// ---------------------------------------------------------------------------

describe("tool results carry the time they were fetched", () => {
  it("stamps a result once, so a cache hit reports the original time", async () => {
    const registry = new ToolRegistry();
    const first = await registry.dispatchToolCall("no_such_tool_for_this_test", {});
    assert.equal(first.isError, true);
    assert.equal(first.fetchedAt, undefined, "an error is not a read");
  });
});

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const USAGE = {
  inputTokens: { total: 10 }, outputTokens: { total: 5 }, totalTokens: { total: 15 }, reasoningTokens: { total: undefined },
};
const VERDICT_OK = JSON.stringify({ isValid: true, discrepancies: [] });
const FINAL = "Hart over 7.5 rebounds is 50¢ on Polymarket (read 23:49 UTC).";
const HISTORY = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
const REQUEST = "What is the Josh Hart rebounds line on Polymarket?";

let callSeq = 0;
const toolCall = (toolName, input) => ({ type: "tool-call", toolCallId: `call_${++callSeq}`, toolName, input: JSON.stringify(input) });
const say = (text) => ({ type: "text", text });
const generated = (content) => ({
  content,
  finishReason: { unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
  usage: USAGE,
  warnings: [],
});

/** One scripted step per tool-bearing call; tool-less calls (router, fact-check) get a clean verdict. */
function scripted(steps) {
  const chat = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      if (!options.tools || options.tools.length === 0 || /isValid/.test(JSON.stringify(options.prompt))) return generated([say(VERDICT_OK)]);
      chat.push(options);
      return generated(steps[chat.length - 1] ?? [say(FINAL)]);
    },
  });
  return { model, chat };
}
const offeredNames = (options) => (options.tools ?? []).map((t) => t.name);

function newEngine(model, config = {}) {
  const engine = new sportsclawEngine({ provider: "anthropic", model: "fake-answer-model", thinkingBudget: 0, maxTurns: 6, ...config });
  engine.mainModel = model;
  // One installed Polymarket reader whose result is a fixture, stamped as fetched at READ_MS.
  engine.registry.injectSchema({
    sport: "polymarket",
    tools: [{
      name: "polymarket_get_market_details", command: "get_market_details", description: "One Polymarket market",
      parameters: { type: "object", properties: { market_id: { type: "string" } } },
    }],
  });
  engine.registry.dispatchToolCall = async () => ({ content: ok(skillMarket()), fetchedAt: READ_MS });
  return engine;
}

async function runMarket(engine, extra = {}) {
  const results = [];
  const text = await engine.run(REQUEST, {
    historyMode: "caller",
    history: clone(HISTORY),
    market: clone(TURN),
    onMarketResult: (r) => results.push(clone(r)),
    ...extra,
  });
  return { text, results };
}

describe("engine.run with market", () => {
  it("validates before any model work", async () => {
    const { model } = scripted([]);
    const engine = newEngine(model);
    await assert.rejects(engine.run(REQUEST, { historyMode: "caller", history: clone(HISTORY), market: clone(TURN) }), /onMarketResult/);
    await assert.rejects(runMarket(engine, { market: { ...TURN, nonce: "x" } }), /invalid market turn input/);
    assert.equal(model.doGenerateCalls.length, 0);
  });

  it("offers cite_markets only to an opted-in run and returns the cited market copied from the tool result", async () => {
    const { model, chat } = scripted([
      [toolCall("polymarket_get_market_details", { market_id: "540123" })],
      [toolCall("cite_markets", { market_ids: ["540123", "999"] })],
      [say(FINAL)],
    ]);
    const { text, results } = await runMarket(newEngine(model));
    assert.ok(offeredNames(chat[0]).includes("cite_markets"), "offered");
    assert.match(JSON.stringify(chat[0].prompt), /## Market cards/, "the opted-in run is told how to use it");
    assert.equal(text, FINAL);
    assert.deepEqual(results, [RESULT], "one result, bound to the nonce, with the price and the read time of the tool result");
  });

  it("offers cite_markets on an advisory route too, where only skill tools are shortlisted", async () => {
    // Advisory routing that shortlists the one installed Polymarket reader (c0).
    const routing = {
      provider: "jev", dataPolicy: "cloud_allowed", env: { TYPESAFE_API_KEY: "synthetic-key" },
      transport: async (_url, init) => {
        const body = JSON.parse(init.body);
        const answers = {};
        for (const [id, question] of Object.entries(body.questions)) {
          const choice = id === "disposition" ? "select" : id === "c0" ? "required" : "not_required";
          const labels = Object.keys(question.criteria);
          answers[id] = { type: "choice", choice, confidence: 0.97, probabilities: Object.fromEntries(labels.map((l) => [l, l === choice ? 1 : 0])) };
        }
        return new Response(JSON.stringify({ model: body.model, answers }), { status: 200, headers: { "content-type": "application/json" } });
      },
    };
    const { model, chat } = scripted([
      [toolCall("polymarket_get_market_details", { market_id: "540123" })],
      [toolCall("cite_markets", { market_ids: ["540123"] })],
      [say(FINAL)],
    ]);
    const { results } = await runMarket(newEngine(model, { routing }));
    assert.ok(offeredNames(chat[0]).includes("polymarket_get_market_details"), "the route shortlisted the reader");
    assert.ok(offeredNames(chat[0]).includes("cite_markets"), "the selector is offered beside it");
    assert.deepEqual(results, [RESULT]);
  });

  it("returns no cards when the model cites nothing, or cites before reading", async () => {
    const quiet = scripted([[toolCall("polymarket_get_market_details", { market_id: "540123" })], [say(FINAL)]]);
    assert.deepEqual((await runMarket(newEngine(quiet.model))).results, [{ ...EMPTY, checkedAt: READ_AT }], "a market was read, so this is not none_found");
    const early = scripted([[toolCall("cite_markets", { market_ids: ["540123"] })], [say(FINAL)]]);
    assert.deepEqual((await runMarket(newEngine(early.model))).results, [EMPTY], "no polymarket call, no check time");
  });

  it("reports none_found when the only polymarket result is an empty listing, and not when another result blocks it", async () => {
    const steps = () => [[toolCall("polymarket_get_market_details", { market_id: "540123" })], [toolCall("polymarket_get_market_details", { market_id: "540124" })], [say(FINAL)]];
    const engineReturning = (model, contents) => {
      const engine = newEngine(model);
      let call = 0;
      engine.registry.dispatchToolCall = async () => ({ content: contents[Math.min(call, contents.length - 1)], fetchedAt: READ_MS + 60_000 * call++ });
      return engine;
    };
    const emptyListing = ok({ markets: [], count: 0 });
    const none = await runMarket(engineReturning(scripted(steps()).model, [emptyListing, emptyListing]));
    assert.deepEqual(none.results, [{ ...NONE_FOUND, checkedAt: "2026-11-21T23:50:12.345Z" }]);
    assert.deepEqual(wire.parseMarketTurnResult(none.results[0], TURN), none.results[0]);
    const blocked = await runMarket(engineReturning(scripted(steps()).model, [emptyListing, ok({ token_id: "111", price: 0.5 })]));
    assert.deepEqual(blocked.results, [{ ...EMPTY, checkedAt: "2026-11-21T23:50:12.345Z" }]);
  });

  it("is denied by an allowlist that omits it", async () => {
    const { model, chat } = scripted([[toolCall("polymarket_get_market_details", { market_id: "540123" })], [say(FINAL)]]);
    const { results } = await runMarket(newEngine(model, { toolAllowlist: ["polymarket_get_market_details"] }));
    assert.equal(offeredNames(chat[0]).includes("cite_markets"), false);
    assert.doesNotMatch(JSON.stringify(chat[0].prompt), /## Market cards/);
    assert.deepEqual(results, [DENIED], "denied reports no check time, though a polymarket result was read");
  });

  it("leaves a run without the envelope unchanged", async () => {
    const { model, chat } = scripted([[toolCall("polymarket_get_market_details", { market_id: "540123" })], [say(FINAL)]]);
    const text = await newEngine(model).run(REQUEST, { historyMode: "caller", history: clone(HISTORY) });
    assert.equal(text, FINAL);
    assert.equal(offeredNames(chat[0]).includes("cite_markets"), false);
    assert.doesNotMatch(JSON.stringify(chat[0].prompt), /## Market cards/);
  });
});

// ---------------------------------------------------------------------------
// Combo cards (combo-card-v1, opt-in on market-turn-v1)
// ---------------------------------------------------------------------------

const COMBO_TURN = Object.freeze({ ...TURN, combo: "combo-card-v1" });
const legOf = (over = {}) => ({
  venue: "polymarket", marketId: "540123", question: "Josh Hart over 7.5 rebounds?", outcome: "Over",
  price: 0.5, readAt: READ_AT, case: "He has cleared it in most recent starts.", source: "ESPN box scores", ...over,
});
const COMBO = Object.freeze({
  contract: "combo-card-v1",
  legs: [legOf(), legOf({ marketId: "540124", question: "Knicks to win?", outcome: "Yes", price: 0.6 })],
  combinedPrice: 0.3,
  sharedEvent: false,
});

describe("combo-card-v1 wire", () => {
  it("accepts the opt-in input and keeps the plain input unchanged", () => {
    assert.deepEqual(wire.parseMarketTurnInput(clone(COMBO_TURN)), COMBO_TURN);
    assert.deepEqual(wire.parseMarketTurnInput(clone(TURN)), TURN);
    assert.equal(wire.parseMarketTurnInput({ ...TURN, combo: "combo-card-v2" }), null);
    assert.equal(wire.parseMarketTurnInput({ ...TURN, combo: true }), null);
  });

  it("validates a combo exactly, with the combined price computed from the legs", () => {
    assert.deepEqual(wire.parseComboCard(clone(COMBO)), COMBO);
    const bad = {
      "one leg": { ...COMBO, legs: [legOf()], combinedPrice: 0.5 },
      "seven legs": { ...COMBO, legs: Array.from({ length: 7 }, (_, i) => legOf({ marketId: String(i) })), combinedPrice: 0.0078 },
      "same market twice": { ...COMBO, legs: [legOf(), legOf()], combinedPrice: 0.25 },
      "wrong combined price": { ...COMBO, combinedPrice: 0.31 },
      "link in a case": { ...COMBO, legs: [legOf({ case: "See https://example.com" }), COMBO.legs[1]] },
      "domain as a source": { ...COMBO, legs: [legOf({ source: "espn.com" }), COMBO.legs[1]] },
      "price over 1": { ...COMBO, legs: [legOf({ price: 1.2 }), COMBO.legs[1]], combinedPrice: 0.72 },
      "extra key": { ...COMBO, note: "x" },
      "sharedEvent not boolean": { ...COMBO, sharedEvent: "no" },
    };
    for (const [label, value] of Object.entries(bad)) assert.equal(wire.parseComboCard(value), null, label);
  });

  it("binds a combo key to the inputs that asked for one, and only those", () => {
    const withCombo = { ...RESULT, combo: clone(COMBO) };
    assert.deepEqual(wire.parseMarketTurnResult(clone(withCombo), COMBO_TURN), withCombo);
    assert.deepEqual(wire.parseMarketTurnResult({ ...RESULT, combo: null }, COMBO_TURN), { ...RESULT, combo: null });
    assert.equal(wire.parseMarketTurnResult(clone(RESULT), COMBO_TURN), null, "asked, so the key is required");
    assert.equal(wire.parseMarketTurnResult(clone(withCombo), TURN), null, "not asked, so the key is refused");
    assert.equal(wire.parseMarketTurnResult({ ...DENIED, combo: clone(COMBO) }, COMBO_TURN), null, "denied shows no combo");
  });
});

describe("combo collector", () => {
  const explain = (collector, legs) => collector.comboTool.execute({ legs }, { toolCallId: "c", messages: [] }).then(JSON.parse);
  const pick = (over = {}) => ({ market_id: "540123", outcome: "over", case: "He has cleared it in most recent starts.", source: "ESPN box scores", ...over });
  const twoMarkets = () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_market_details", ok(skillMarket()), READ_MS);
    collector.record("polymarket_get_market_details", ok(skillMarket({
      id: "540124", question: "Knicks to win?", slug: "nba-por-nyk-ml",
      outcomes: [{ name: "Yes", price: 0.6 }, { name: "No", price: 0.4 }],
    })), READ_MS);
    return collector;
  };

  it("copies every price from what was read and computes the combined price", async () => {
    const collector = twoMarkets();
    assert.equal(collector.finishCombo(), null);
    const reply = await explain(collector, [pick(), pick({ market_id: "540124", outcome: "Yes", case: "Home favourite by recent form." })]);
    assert.equal(reply.shown, true);
    const combo = collector.finishCombo();
    assert.deepEqual(combo.legs.map((l) => [l.marketId, l.outcome, l.price]), [["540123", "Over", 0.5], ["540124", "Yes", 0.6]]);
    assert.equal(combo.combinedPrice, 0.3);
    assert.equal(combo.sharedEvent, false);
    assert.deepEqual(wire.parseComboCard(combo), combo);
  });

  it("shows nothing when any leg is refused, and says why", async () => {
    const collector = twoMarkets();
    const reply = await explain(collector, [pick(), pick({ market_id: "nope" }), pick({ market_id: "540124", outcome: "Maybe" }), pick({ case: "x" })]);
    assert.equal(reply.shown, false);
    assert.deepEqual(reply.refused.map((r) => r.leg), [2, 3, 4]);
    assert.match(reply.refused[1].reason, /Yes, No/);
    assert.equal(collector.finishCombo(), null);
    assert.equal((await explain(collector, [pick(), pick({ market_id: "540124", outcome: "Yes", source: "www.example.org" })])).shown, false, "no link as a source");
    assert.equal((await explain(collector, [pick()])).shown, false, "one leg is not a combo");
  });

  it("flags legs read under the same event, and refuses a closed market", async () => {
    const collector = wire.createMarketCardCollector();
    collector.record("polymarket_get_event_details", ok({ id: "9911", slug: "nba-por-nyk-2026-11-21", markets: [
      skillMarket(), skillMarket({ id: "540124", slug: "x", outcomes: [{ name: "Yes", price: 0.6 }, { name: "No", price: 0.4 }] }),
      skillMarket({ id: "540125", slug: "y", status: "closed" }),
    ] }), READ_MS);
    await explain(collector, [pick(), pick({ market_id: "540124", outcome: "yes" })]);
    assert.equal(collector.finishCombo().sharedEvent, true);
    const reply = await explain(collector, [pick(), pick({ market_id: "540125" })]);
    assert.match(reply.refused[0].reason, /closed/);
  });

  it("reset forgets the combo; a checkpoint restores it", async () => {
    const collector = twoMarkets();
    await explain(collector, [pick(), pick({ market_id: "540124", outcome: "Yes" })]);
    const restore = collector.checkpoint();
    collector.reset();
    assert.equal(collector.finishCombo(), null);
    restore();
    assert.equal(collector.finishCombo().combinedPrice, 0.3);
  });

  it("only a caller that asked gets the combo key", async () => {
    const collector = twoMarkets();
    await explain(collector, [pick(), pick({ market_id: "540124", outcome: "Yes" })]);
    assert.equal(Object.hasOwn(wire.marketTurnResult(TURN, collector, false), "combo"), false);
    assert.equal(wire.marketTurnResult(COMBO_TURN, collector, false).combo.combinedPrice, 0.3);
    assert.equal(wire.marketTurnResult(COMBO_TURN, collector, true).combo, null, "denied");
    assert.equal(wire.marketTurnResult(COMBO_TURN, collector, false, true).combo, null, "combo tool denied");
  });
});

describe("engine.run with a combo", () => {
  it("offers explain_combo only when asked, and returns the combo bound to the nonce", async () => {
    const { model, chat } = scripted([
      [toolCall("polymarket_get_market_details", { market_id: "540123" })],
      [toolCall("explain_combo", { legs: [
        { market_id: "540123", outcome: "Over", case: "Cleared it in most recent starts.", source: "ESPN box scores" },
        { market_id: "540123", outcome: "Under", case: "Same market twice is refused.", source: "ESPN" },
      ] })],
      [say(FINAL)],
    ]);
    const { results } = await runMarket(newEngine(model), { market: clone(COMBO_TURN) });
    assert.ok(offeredNames(chat[0]).includes("explain_combo"));
    assert.match(JSON.stringify(chat[0].prompt), /## Combo cards/);
    assert.equal(results.length, 1);
    assert.equal(results[0].combo, null, "a refused combo is not shown");
    assert.deepEqual(wire.parseMarketTurnResult(results[0], COMBO_TURN), results[0]);
  });

  it("is not offered to a plain market run, nor through an allowlist that omits it", async () => {
    const plain = scripted([[say(FINAL)]]);
    const { results } = await runMarket(newEngine(plain.model));
    assert.equal(offeredNames(plain.chat[0]).includes("explain_combo"), false);
    assert.doesNotMatch(JSON.stringify(plain.chat[0].prompt), /## Combo cards/);
    assert.equal(Object.hasOwn(results[0], "combo"), false);
    const listed = scripted([[say(FINAL)]]);
    const denied = await runMarket(newEngine(listed.model, { toolAllowlist: ["polymarket_get_market_details", "cite_markets"] }), { market: clone(COMBO_TURN) });
    assert.equal(offeredNames(listed.chat[0]).includes("explain_combo"), false);
    assert.equal(denied.results[0].combo, null);
  });
});
