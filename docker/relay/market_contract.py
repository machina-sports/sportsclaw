"""market-turn-v1 — stdlib mirror of the engine's market card wire.

The relay validates an opt-in market request before spawning the engine and
verifies the engine's typed result before reporting success. Free of any
aiohttp import, like artifact_contract.py, so it is testable without the web
stack.

    MarketTurnInput  {contract, nonce}
    MarketTurnResult {contract, nonce, markets: [market-card-v1] (0..3),
                      reasonCode: "denied" | "none_found" | None, checkedAt | None}
    market-card-v1   {contract, venue: "polymarket" | "kalshi", id, question, slug, eventSlug,
                      status, outcomes: [{name, price}] (2..4), volume, liquidity,
                      gameStartTime, readAt}

Combo opt-in (combo-card-v1): an input may add `combo: "combo-card-v1"`; only
then does the result carry a `combo` key, a combo card or None:

    combo-card-v1    {contract, legs: [leg] (2..6, distinct markets), combinedPrice, sharedEvent}
    leg              {venue, marketId, question, outcome, price, readAt, case, source}

`combinedPrice` is the product of the leg prices rounded to 4 decimals, and
`case` and `source` never carry a link. A denied result never has a combo.

`checkedAt` has the format of a card's `readAt`. Cards and `none_found` need
one; `denied` never has one. Cards and a reason never coexist.

Parsers return a fresh copy or None and never raise. The gate comes from the
server environment only: a request body can never enable market cards.
"""

import math
import os
import re

MARKET_TURN_CONTRACT = "market-turn-v1"
MARKET_CARD_CONTRACT = "market-card-v1"
VENUES = ("polymarket", "kalshi")
MAX_MARKETS = 3
MAX_ID_CHARS = 64
MAX_QUESTION_CHARS = 300
MAX_SLUG_CHARS = 200
MIN_OUTCOMES = 2
MAX_OUTCOMES = 4
MAX_OUTCOME_NAME_CHARS = 80
MAX_GAME_START_CHARS = 40
COMBO_CARD_CONTRACT = "combo-card-v1"
MIN_COMBO_LEGS = 2
MAX_COMBO_LEGS = 6
MAX_COMBO_CASE_CHARS = 200
MAX_COMBO_SOURCE_CHARS = 60

_REASONS = {"denied", "none_found"}
_STATUSES = {"active", "closed", "inactive"}
_NONCE = re.compile(r"[A-Za-z0-9_-]{16,64}")
# Polymarket ids are digits; Kalshi tickers are upper-case words joined by `-`, some with a `.`.
_ID = re.compile(r"[A-Za-z0-9_.-]+")
_SLUG = re.compile(r"[a-z0-9-]*")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# ASCII digits only, like \d in a JavaScript RegExp without the u flag.
_READ_AT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
_LINKISH = re.compile(r"https?:|www\.|[a-z0-9-]\.(?:com|net|org|io|us|co|app|gg|bet)\b", re.IGNORECASE)
_COMBO_KEYS = ("contract", "legs", "combinedPrice", "sharedEvent")
_LEG_KEYS = ("venue", "marketId", "question", "outcome", "price", "readAt", "case", "source")
_CARD_KEYS = ("contract", "venue", "id", "question", "slug", "eventSlug", "status", "outcomes",
              "volume", "liquidity", "gameStartTime", "readAt")


def market_cards_enabled(env=None) -> bool:
    env = os.environ if env is None else env
    return env.get("SPORTSCLAW_MARKET_CARDS_ENABLED") == "true"


def _js_len(text: str) -> int:
    """String length in UTF-16 code units, like JavaScript's String.length."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _well_formed(text: str) -> bool:
    """False for text with a lone surrogate (not valid Unicode)."""
    try:
        text.encode("utf-8")
        return True
    except UnicodeEncodeError:
        return False


def _exact(value, keys):
    if type(value) is not dict or len(value) != len(keys) or any(key not in value for key in keys):
        return None
    return value


def _label(value, max_chars) -> bool:
    """Display text: non-blank, bounded in UTF-16 units, no C0/C1 controls, well-formed."""
    return (type(value) is str and bool(value.strip()) and _js_len(value) <= max_chars
            and not _CONTROL.search(value) and _well_formed(value))


def _number(value, maximum=None) -> bool:
    """A real, finite, non-negative number. Booleans are never numbers."""
    if type(value) not in (int, float):
        return False
    try:
        number = float(value)
    except OverflowError:
        return False
    return math.isfinite(number) and number >= 0 and (maximum is None or number <= maximum)


def _slug(value, min_chars) -> bool:
    return type(value) is str and min_chars <= len(value) <= MAX_SLUG_CHARS and bool(_SLUG.fullmatch(value))


def _parse_outcome(value):
    raw = _exact(value, ("name", "price"))
    if raw is None or not _label(raw["name"], MAX_OUTCOME_NAME_CHARS) or not _number(raw["price"], 1):
        return None
    return {"name": raw["name"], "price": raw["price"]}


def parse_market_card(value):
    raw = _exact(value, _CARD_KEYS)
    if raw is None or raw["contract"] != MARKET_CARD_CONTRACT or raw["venue"] not in VENUES:
        return None
    card_id, status, outcomes = raw["id"], raw["status"], raw["outcomes"]
    if type(card_id) is not str or len(card_id) > MAX_ID_CHARS or not _ID.fullmatch(card_id):
        return None
    if not _label(raw["question"], MAX_QUESTION_CHARS) or not _slug(raw["slug"], 0):
        return None
    if raw["eventSlug"] is not None and not _slug(raw["eventSlug"], 1):
        return None
    if type(status) is not str or status not in _STATUSES:
        return None
    if type(outcomes) is not list or not MIN_OUTCOMES <= len(outcomes) <= MAX_OUTCOMES:
        return None
    parsed = [_parse_outcome(outcome) for outcome in outcomes]
    if any(outcome is None for outcome in parsed):
        return None
    if any(raw[key] is not None and not _number(raw[key]) for key in ("volume", "liquidity")):
        return None
    start = raw["gameStartTime"]
    if start is not None and (type(start) is not str or not start or _js_len(start) > MAX_GAME_START_CHARS
                              or _CONTROL.search(start) or not _well_formed(start)):
        return None
    if type(raw["readAt"]) is not str or not _READ_AT.fullmatch(raw["readAt"]):
        return None
    return {"contract": MARKET_CARD_CONTRACT, "venue": raw["venue"], "id": card_id, "question": raw["question"],
            "slug": raw["slug"], "eventSlug": raw["eventSlug"], "status": status, "outcomes": parsed,
            "volume": raw["volume"], "liquidity": raw["liquidity"], "gameStartTime": start,
            "readAt": raw["readAt"]}


def parse_market_turn_input(value):
    raw = _exact(value, ("contract", "nonce")) or _exact(value, ("contract", "nonce", "combo"))
    if raw is None or raw["contract"] != MARKET_TURN_CONTRACT:
        return None
    nonce = raw["nonce"]
    if type(nonce) is not str or not _NONCE.fullmatch(nonce):
        return None
    if "combo" in raw:
        if raw["combo"] != COMBO_CARD_CONTRACT:
            return None
        return {"contract": MARKET_TURN_CONTRACT, "nonce": nonce, "combo": COMBO_CARD_CONTRACT}
    return {"contract": MARKET_TURN_CONTRACT, "nonce": nonce}


def _combo_text(value, max_chars) -> bool:
    return _label(value, max_chars) and not _LINKISH.search(value)


def combo_price(prices):
    """Same rounding as the engine: Math.round(product * 10000) / 10000."""
    product = 1.0
    for price in prices:
        product *= price
    return math.floor(product * 10_000 + 0.5) / 10_000


def parse_combo_card(value):
    raw = _exact(value, _COMBO_KEYS)
    if raw is None or raw["contract"] != COMBO_CARD_CONTRACT or type(raw["sharedEvent"]) is not bool:
        return None
    legs = raw["legs"]
    if type(legs) is not list or not MIN_COMBO_LEGS <= len(legs) <= MAX_COMBO_LEGS:
        return None
    parsed = []
    for item in legs:
        leg = _exact(item, _LEG_KEYS)
        if leg is None or leg["venue"] not in VENUES:
            return None
        market_id = leg["marketId"]
        if type(market_id) is not str or len(market_id) > MAX_ID_CHARS or not _ID.fullmatch(market_id):
            return None
        if any(p["venue"] == leg["venue"] and p["marketId"] == market_id for p in parsed):
            return None
        if not _label(leg["question"], MAX_QUESTION_CHARS) or not _label(leg["outcome"], MAX_OUTCOME_NAME_CHARS):
            return None
        if not _number(leg["price"], 1):
            return None
        if type(leg["readAt"]) is not str or not _READ_AT.fullmatch(leg["readAt"]):
            return None
        if not _combo_text(leg["case"], MAX_COMBO_CASE_CHARS) or not _combo_text(leg["source"], MAX_COMBO_SOURCE_CHARS):
            return None
        parsed.append({key: leg[key] for key in _LEG_KEYS})
    combined = raw["combinedPrice"]
    if type(combined) not in (int, float) or combined != combo_price([p["price"] for p in parsed]):
        return None
    return {"contract": COMBO_CARD_CONTRACT, "legs": parsed, "combinedPrice": combined,
            "sharedEvent": raw["sharedEvent"]}


def parse_market_turn_result(value, turn_input):
    """The result for this exact input, or None.

    Market cards and a reason never coexist; cards and none_found need a
    checkedAt; denied never has one.
    """
    turn = parse_market_turn_input(turn_input)
    keys = ("contract", "nonce", "markets", "reasonCode", "checkedAt")
    raw = _exact(value, keys + ("combo",) if turn is not None and "combo" in turn else keys)
    if turn is None or raw is None or raw["contract"] != MARKET_TURN_CONTRACT or raw["nonce"] != turn["nonce"]:
        return None
    reason = raw["reasonCode"]
    if reason is not None and (type(reason) is not str or reason not in _REASONS):
        return None
    checked_at = raw["checkedAt"]
    if checked_at is not None and (type(checked_at) is not str or not _READ_AT.fullmatch(checked_at)):
        return None
    if type(raw["markets"]) is not list or len(raw["markets"]) > MAX_MARKETS:
        return None
    markets = [parse_market_card(card) for card in raw["markets"]]
    if any(card is None for card in markets) or len({card["id"] for card in markets}) != len(markets):
        return None
    if markets and (reason is not None or checked_at is None):
        return None
    if reason == "denied" and checked_at is not None:
        return None
    if reason == "none_found" and checked_at is None:
        return None
    result = {"contract": MARKET_TURN_CONTRACT, "nonce": turn["nonce"], "markets": markets, "reasonCode": reason,
              "checkedAt": checked_at}
    if "combo" in turn:
        combo = None
        if raw["combo"] is not None:
            combo = parse_combo_card(raw["combo"])
            if combo is None or reason == "denied":
                return None
        result["combo"] = combo
    return result
