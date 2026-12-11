"""stat-turn-v1 — stdlib mirror of the engine's stat trend card wire.

The relay validates an opt-in stat request before spawning the engine and
verifies the engine's typed result before reporting success. Free of any
aiohttp import, like market_contract.py.

    StatTurnInput  {contract, nonce}
    StatTurnResult {contract, nonce, cards: [stat-card-v1] (0..2), reasonCode: "denied" | None}
    stat-card-v1   {contract, player, playerId, stats: [key] (1..3), statLabel, line, lineSource,
                    games: [{gameId, date, opponent, homeAway, value}] (3..20, oldest first),
                    source: "espn" | "nba-stats", readAt}

Parsers return a fresh copy or None and never raise. The gate comes from the
server environment only: a request body can never enable stat cards.
"""

import math
import os
import re

from market_contract import _exact, _label, _NONCE, _READ_AT

STAT_TURN_CONTRACT = "stat-turn-v1"
STAT_CARD_CONTRACT = "stat-card-v1"
MAX_CARDS = 2
MIN_GAMES = 3
MAX_GAMES = 20
MAX_KEYS = 3
MAX_PLAYER_CHARS = 80
MAX_LABEL_CHARS = 40

_SOURCES = {"espn", "nba-stats"}
_LINE_SOURCES = {"question", "market"}
_PLAYER_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
_STAT_KEY = re.compile(r"[A-Za-z0-9_.%+-]{1,64}")
_GAME_ID = re.compile(r"[A-Za-z0-9_-]{1,40}")
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_OPPONENT = re.compile(r"[A-Za-z0-9 .&'-]{1,16}")
_CARD_KEYS = ("contract", "player", "playerId", "stats", "statLabel", "line", "lineSource", "games", "source", "readAt")
_GAME_KEYS = ("gameId", "date", "opponent", "homeAway", "value")


def stat_cards_enabled(env=None) -> bool:
    env = os.environ if env is None else env
    return env.get("SPORTSCLAW_STAT_CARDS_ENABLED") == "true"


def _real(value, low, high) -> bool:
    if type(value) not in (int, float):
        return False
    try:
        number = float(value)
    except OverflowError:
        return False
    return math.isfinite(number) and low <= number <= high


def _parse_game(value):
    raw = _exact(value, _GAME_KEYS)
    if raw is None:
        return None
    if type(raw["gameId"]) is not str or not _GAME_ID.fullmatch(raw["gameId"]):
        return None
    if type(raw["date"]) is not str or not _DATE.fullmatch(raw["date"]):
        return None
    if raw["opponent"] is not None and (type(raw["opponent"]) is not str or not _OPPONENT.fullmatch(raw["opponent"])):
        return None
    if raw["homeAway"] not in (None, "home", "away"):
        return None
    if not _real(raw["value"], -10_000, 10_000):
        return None
    return {key: raw[key] for key in _GAME_KEYS}


def parse_stat_card(value):
    raw = _exact(value, _CARD_KEYS)
    if raw is None or raw["contract"] != STAT_CARD_CONTRACT:
        return None
    if not _label(raw["player"], MAX_PLAYER_CHARS) or not _label(raw["statLabel"], MAX_LABEL_CHARS):
        return None
    if type(raw["playerId"]) is not str or not _PLAYER_ID.fullmatch(raw["playerId"]):
        return None
    stats = raw["stats"]
    if type(stats) is not list or not 1 <= len(stats) <= MAX_KEYS or len(set(map(str, stats))) != len(stats):
        return None
    if any(type(key) is not str or not _STAT_KEY.fullmatch(key) for key in stats):
        return None
    line, source = raw["line"], raw["lineSource"]
    if line is None:
        if source is not None:
            return None
    elif not _real(line, 0, 10_000) or type(source) is not str or source not in _LINE_SOURCES:
        return None
    games = raw["games"]
    if type(games) is not list or not MIN_GAMES <= len(games) <= MAX_GAMES:
        return None
    parsed = [_parse_game(game) for game in games]
    if any(game is None for game in parsed) or len({g["gameId"] for g in parsed}) != len(parsed):
        return None
    if any(parsed[i]["date"] > parsed[i + 1]["date"] for i in range(len(parsed) - 1)):
        return None
    if type(raw["source"]) is not str or raw["source"] not in _SOURCES:
        return None
    if type(raw["readAt"]) is not str or not _READ_AT.fullmatch(raw["readAt"]):
        return None
    return {"contract": STAT_CARD_CONTRACT, "player": raw["player"], "playerId": raw["playerId"], "stats": list(stats),
            "statLabel": raw["statLabel"], "line": line, "lineSource": source, "games": parsed,
            "source": raw["source"], "readAt": raw["readAt"]}


def parse_stat_turn_input(value):
    raw = _exact(value, ("contract", "nonce"))
    if raw is None or raw["contract"] != STAT_TURN_CONTRACT:
        return None
    nonce = raw["nonce"]
    if type(nonce) is not str or not _NONCE.fullmatch(nonce):
        return None
    return {"contract": STAT_TURN_CONTRACT, "nonce": nonce}


def parse_stat_turn_result(value, turn_input):
    """The result for this exact input, or None. Cards and a reason never coexist."""
    turn = parse_stat_turn_input(turn_input)
    raw = _exact(value, ("contract", "nonce", "cards", "reasonCode"))
    if turn is None or raw is None or raw["contract"] != STAT_TURN_CONTRACT or raw["nonce"] != turn["nonce"]:
        return None
    reason = raw["reasonCode"]
    if reason not in (None, "denied"):
        return None
    if type(raw["cards"]) is not list or len(raw["cards"]) > MAX_CARDS:
        return None
    cards = [parse_stat_card(card) for card in raw["cards"]]
    if any(card is None for card in cards) or (cards and reason is not None):
        return None
    return {"contract": STAT_TURN_CONTRACT, "nonce": turn["nonce"], "cards": cards, "reasonCode": reason}
