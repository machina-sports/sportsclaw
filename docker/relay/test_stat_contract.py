"""Relay stat contract — `stat-turn-v1` through the real relay handlers.

Reuses the market contract test harness (stubbed aiohttp, fake CLI that
records argv/stdin and prints scripted NDJSON). No Docker, network or
credentials. Run: cd docker/relay && python3 -m unittest test_stat_contract
"""

import json
import os
import unittest

import test_market_contract as harness
from test_market_contract import RelayCase, copy, HISTORY

STAT_GATE = "SPORTSCLAW_STAT_CARDS_ENABLED"
NONCE = "nonce_PRIVATEstat12345"
TURN = {"contract": "stat-turn-v1", "nonce": NONCE}
GAMES = [
    {"gameId": f"40170000{i}", "date": f"2026-11-0{i}", "opponent": "BOS", "homeAway": "home", "value": v}
    for i, v in ((1, 20), (2, 30), (3, 25))
]
CARD = {
    "contract": "stat-card-v1", "player": "PRIVATE_PLAYER LeBron James", "playerId": "1966", "stats": ["points"],
    "statLabel": "Points", "line": 24.5, "lineSource": "question", "games": GAMES, "source": "espn",
    "readAt": "2026-12-10T23:49:12.345Z",
}
PROSE = "He went over in 2 of 3."


def setUpModule():
    # A fresh work dir each time; the relay read its CLI path once, at import, so point it there again.
    harness.setUpModule()
    global relay_server, stat_contract
    import relay_server as relay  # noqa: E402
    import stat_contract as contract  # noqa: E402
    relay.SPORTSCLAW_ENTRY = os.environ["SPORTSCLAW_ENTRY"]
    relay_server, stat_contract = relay, contract


def tearDownModule():
    harness.tearDownModule()


def result(cards=(), reason=None, nonce=NONCE):
    return {"contract": "stat-turn-v1", "nonce": nonce, "cards": copy(list(cards)), "reasonCode": reason}


def body(**extra):
    return dict({"prompt": "Is LeBron over 24.5 points?", "history_mode": "caller", "history": copy(HISTORY),
                 "stat": copy(TURN)}, **extra)


class StatWire(unittest.TestCase):
    def test_valid_and_invalid_cards(self):
        self.assertEqual(stat_contract.parse_stat_card(copy(CARD)), CARD)
        bad = {
            "extra key": dict(copy(CARD), extra=1),
            "too few games": dict(copy(CARD), games=GAMES[:2]),
            "unordered": dict(copy(CARD), games=list(reversed(copy(GAMES)))),
            "line without source": dict(copy(CARD), lineSource=None),
            "source without line": dict(copy(CARD), line=None),
            "bool value": dict(copy(CARD), games=[dict(GAMES[0], value=True), *GAMES[1:]]),
            "unknown source": dict(copy(CARD), source="made-up"),
            "duplicate stat": dict(copy(CARD), stats=["points", "points"]),
        }
        for label, value in bad.items():
            with self.subTest(label):
                self.assertIsNone(stat_contract.parse_stat_card(value))

    def test_result_binds_the_nonce(self):
        self.assertEqual(stat_contract.parse_stat_turn_result(result([CARD]), TURN), result([CARD]))
        self.assertIsNone(stat_contract.parse_stat_turn_result(result([CARD], nonce="nonce_other_0000000000"), TURN))
        self.assertIsNone(stat_contract.parse_stat_turn_result(result([CARD], reason="denied"), TURN))
        self.assertIsNone(stat_contract.parse_stat_turn_result(result([CARD, CARD, CARD]), TURN))


class StatRelay(RelayCase):
    def setUp(self):
        super().setUp()
        self._stat_gate = os.environ.pop(STAT_GATE, None)

    def tearDown(self):
        super().tearDown()
        if self._stat_gate is not None:
            os.environ[STAT_GATE] = self._stat_gate
        else:
            os.environ.pop(STAT_GATE, None)

    def test_gate_and_history_checked_before_spawn(self):
        self.assertEqual(self.call(relay_server.query_sync, body()).status, 503)
        os.environ[STAT_GATE] = "true"
        self.assertEqual(self.call(relay_server.query_sync, body(history_mode="engine")).status, 400)
        self.assertEqual(self.call(relay_server.query_sync, body(stat={"contract": "stat-turn-v1", "nonce": "x"})).status, 400)
        self.assertEqual(self.call(relay_server.query_stream, body()).status, 400)
        self.assertEqual(self.spawned(), [])

    def test_cards_pass_through_and_input_rides_on_stdin(self):
        os.environ[STAT_GATE] = "true"
        self.child_prints({"type": "result", "text": PROSE, "stat": result([CARD])})
        response = self.call(relay_server.query_sync, body())
        self.assertEqual(response.status, 200, response.data)
        self.assertEqual(response.data["stat"], result([CARD]))
        [spawn] = self.spawned()
        self.assertEqual(json.loads(spawn["stdin"])["stat"], TURN)
        self.assertNotIn(NONCE, " ".join(spawn["argv"]))

    def test_missing_or_unrequested_results_fail_closed(self):
        os.environ[STAT_GATE] = "true"
        self.child_prints({"type": "result", "text": PROSE})
        self.assertEqual(self.call(relay_server.query_sync, body()).status, 502)
        self.child_prints({"type": "result", "text": PROSE, "stat": result([CARD], nonce="nonce_other_0000000000")})
        self.assertEqual(self.call(relay_server.query_sync, body()).status, 502)
        self.child_prints({"type": "result", "text": PROSE, "stat": result([CARD])})
        legacy = {"prompt": "hi", "history_mode": "caller", "history": copy(HISTORY)}
        self.assertEqual(self.call(relay_server.query_sync, legacy).status, 502)


if __name__ == "__main__":
    unittest.main()
