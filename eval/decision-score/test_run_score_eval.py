"""Offline tests for the decision-score harness.

No network and no third-party dependency: the live path (/api/decide) is never
touched — `run_one` is driven with a fake decider. Stdlib unittest only.

Run: python3 -m unittest discover -s eval/decision-score -p 'test_*.py'
"""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_score_eval as ev  # noqa: E402


class FakeNoul:
    """Mimics a NoulAnswer object: `.noul` is the score."""

    def __init__(self, noul):
        self.noul = noul


def ok_result(reason, confidence, risk, model="jev-test"):
    """A typed /api/decide success envelope with three noul answers."""
    return {
        "ok": True,
        "model": model,
        "answers": {
            "reason": {"type": "noul", "noul": reason},
            "confidence": {"type": "noul", "noul": confidence},
            "risk": {"type": "noul", "noul": risk},
        },
        "receipt": {"provider": "jev", "status": "answered"},
    }


class ReadScore(unittest.TestCase):
    def test_from_noul_dict(self):
        self.assertEqual(ev.read_score({"type": "noul", "noul": 0.72}), 0.72)

    def test_from_object(self):
        self.assertEqual(ev.read_score(FakeNoul(0.72)), 0.72)

    def test_from_probability_dict(self):
        self.assertEqual(ev.read_score({"probability": 0.5}), 0.5)

    def test_from_probabilities_map(self):
        self.assertEqual(ev.read_score({"probabilities": {"true": 0.8, "false": 0.2}}), 0.8)

    def test_raises_on_unreadable_shape(self):
        with self.assertRaises(ValueError):
            ev.read_score(object())


class NeedsReview(unittest.TestCase):
    def test_low_mean_flags(self):
        self.assertTrue(ev.needs_review(0.55, {"reason": 0.6, "confidence": 0.5, "risk": 0.55}))

    def test_low_reason_flags_even_if_mean_passes(self):
        scores = {"reason": 0.3, "confidence": 0.9, "risk": 0.9}
        mean = round(sum(scores.values()) / 3, 3)  # 0.70, above PASS_THRESHOLD
        self.assertGreaterEqual(mean, ev.PASS_THRESHOLD)
        self.assertTrue(ev.needs_review(mean, scores))

    def test_good_pick_not_flagged(self):
        self.assertFalse(ev.needs_review(0.80, {"reason": 0.8, "confidence": 0.8, "risk": 0.8}))


class RunOne(unittest.TestCase):
    def test_scores_mean_and_verdict_from_typed_result(self):
        row = ev.run_one(lambda state, questions: ok_result(0.9, 0.8, 0.7),
                         {"id": "x", "channel": "web", "grounded": True})
        self.assertEqual(row["scores"], {"reason": 0.9, "confidence": 0.8, "risk": 0.7})
        self.assertEqual(row["mean"], 0.8)
        self.assertEqual(row["verdict"], "PASS")
        self.assertFalse(row["review"])
        self.assertEqual(row["model"], "jev-test")

    def test_review_flag_on_low_reason(self):
        row = ev.run_one(lambda state, questions: ok_result(0.3, 0.9, 0.9),
                         {"id": "x", "channel": "web", "grounded": True})
        self.assertTrue(row["review"])  # reason 0.3 < REASON_FLOOR

    def test_refused_result_raises(self):
        with self.assertRaises(RuntimeError):
            ev.run_one(lambda state, questions: {"ok": False, "reasonCode": "local_only"},
                       {"id": "x"})

    def test_sends_state_and_questions(self):
        seen = {}

        def decide(state, questions):
            seen["state"], seen["questions"] = state, questions
            return ok_result(0.6, 0.6, 0.6)

        ev.run_one(decide, {"question": "q", "pick": "p", "evidence": "e", "id": "x"})
        self.assertEqual(json.loads(seen["state"]),
                         {"user_question": "q", "pick": "p", "evidence": "e"})
        self.assertEqual(set(seen["questions"]), {"reason", "confidence", "risk"})


class Summarize(unittest.TestCase):
    @staticmethod
    def _row(mean, grounded, review=False, latency=0.3):
        return {"mean": mean, "grounded": grounded, "review": review, "latency_s": latency}

    def test_group_means_and_discrimination(self):
        rows = [self._row(0.72, True), self._row(0.68, True),
                self._row(0.30, False), self._row(0.20, False, review=True)]
        summ = ev.summarize(rows)
        self.assertEqual(summ["n"], 4)
        self.assertEqual(summ["mean_grounded"], 0.70)
        self.assertEqual(summ["mean_ungrounded"], 0.25)
        self.assertTrue(summ["discriminates"])  # 0.70 - 0.25 = 0.45 >= 0.2
        self.assertEqual(summ["flagged_for_review"], 1)

    def test_no_discrimination_when_delta_small(self):
        summ = ev.summarize([self._row(0.60, True), self._row(0.55, False)])
        self.assertFalse(summ["discriminates"])  # delta 0.05 < 0.2


class BuildState(unittest.TestCase):
    def test_shape(self):
        pick = {"question": "q", "pick": "p", "evidence": "e", "id": "x"}
        self.assertEqual(json.loads(ev.build_state(pick)),
                         {"user_question": "q", "pick": "p", "evidence": "e"})


class TestRelayHTTPError(unittest.TestCase):
    def _http_error(self, status, body):
        import io
        import urllib.error

        return urllib.error.HTTPError(
            "http://relay/api/decide", status, "Service Unavailable", {}, io.BytesIO(body)
        )

    def test_reads_relay_error_message(self):
        err = ev.relay_error(
            self._http_error(503, b'{"status": false, "error": "decision API is disabled by data policy"}')
        )
        self.assertEqual(str(err), "HTTP 503: decision API is disabled by data policy")
        self.assertTrue(err.fatal)

    def test_non_json_body_keeps_status_line(self):
        err = ev.relay_error(self._http_error(429, b"<html>busy</html>"))
        self.assertEqual(str(err), "HTTP 429: Service Unavailable")
        self.assertFalse(err.fatal)


if __name__ == "__main__":
    unittest.main()
