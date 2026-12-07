"""Offline tests for the decision-score harness. No network, no google-genai."""

import pytest

import run_score_eval as ev


class FakeNoul:
    """Mimics a NoulAnswer: `.noul` is the score, `.confidence` the self-rating."""

    def __init__(self, noul, confidence=None):
        self.noul = noul
        if confidence is not None:
            self.confidence = confidence


def test_read_score_from_object():
    assert ev.read_score(FakeNoul(0.72)) == 0.72


def test_read_score_from_dict():
    assert ev.read_score({"probability": 0.5}) == 0.5


def test_read_score_from_probabilities_map():
    class A:
        probabilities = {"true": 0.8, "false": 0.2}

    assert ev.read_score(A()) == 0.8


def test_read_score_raises_on_unreadable_shape():
    with pytest.raises(ValueError):
        ev.read_score(object())


def test_read_confidence_optional():
    assert ev.read_confidence(FakeNoul(0.7, confidence=0.9)) == 0.9
    assert ev.read_confidence(FakeNoul(0.7)) is None


def test_needs_review_on_low_mean():
    # Mean below the review threshold flags the pick.
    assert ev.needs_review(0.55, {"reason": 0.6, "confidence": 0.5, "risk": 0.55})


def test_needs_review_on_low_reason_even_if_mean_passes():
    # A reason below the floor flags the pick even when the mean clears 0.60.
    scores = {"reason": 0.3, "confidence": 0.9, "risk": 0.9}
    mean = round(sum(scores.values()) / 3, 3)  # 0.70, above PASS_THRESHOLD
    assert mean >= ev.PASS_THRESHOLD
    assert ev.needs_review(mean, scores)


def test_needs_review_false_on_good_pick():
    assert not ev.needs_review(0.80, {"reason": 0.8, "confidence": 0.8, "risk": 0.8})


def _row(mean, grounded, review=False, latency=0.3, cost=0.0001):
    return {"mean": mean, "grounded": grounded, "review": review,
            "latency_s": latency, "cost_usd": cost}


def test_summarize_group_means_and_discrimination():
    rows = [
        _row(0.72, True), _row(0.68, True),
        _row(0.30, False), _row(0.20, False, review=True),
    ]
    summ = ev.summarize(rows)
    assert summ["n"] == 4
    assert summ["mean_grounded"] == 0.70
    assert summ["mean_ungrounded"] == 0.25
    assert summ["discrimina"] is True  # 0.70 - 0.25 = 0.45 >= 0.2
    assert summ["flagged_for_review"] == 1


def test_summarize_no_discrimination_when_delta_small():
    rows = [_row(0.60, True), _row(0.55, False)]
    summ = ev.summarize(rows)
    assert summ["discrimina"] is False  # delta 0.05 < 0.2


def test_build_input_shape():
    import json

    pick = {"question": "q", "pick": "p", "evidence": "e", "id": "x"}
    parsed = json.loads(ev.build_input(pick))
    assert parsed == {"user_question": "q", "pick": "p", "evidence": "e"}
