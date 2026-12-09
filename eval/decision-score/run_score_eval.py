#!/usr/bin/env python3
"""Decision-score evaluation for sports picks.

Scores the REASON, CONFIDENCE and RISK of each pick against the evidence the
pick itself carried. The three propositions are asked as `noul` questions in a
single decision call, each returning a 0-1 score (higher is better). A pick
passes when the mean of the three is at least ``PASS_THRESHOLD``.

Decisions go through the relay's typed decision boundary (``POST /api/decide``),
never a raw model call: the relay owns the provider, model, credential, cloud
consent (``SPORTSCLAW_DECISION_DATA_POLICY``) and deadline. This harness holds
no model key — only the relay's URL and the relay API token.

Input:  picks.json  (an array of pick objects; see picks.sample.json)
Output: results.json + results.md  (per-pick table, pass/fail, latency)

Usage:
    export SPORTSCLAW_DECISION_URL=https://<relay-host>   # relay exposing /api/decide
    export SPORTSCLAW_DECISION_TOKEN=...                   # relay API token (X-Auth-Token)
    python run_score_eval.py           # run the whole dataset
    python run_score_eval.py --dry-run # validate the dataset and print prompts
    python run_score_eval.py --limit 5 # run only the first 5 (quick check)

The relay must have cloud egress opted in (``SPORTSCLAW_DECISION_DATA_POLICY=
cloud_allowed``); otherwise it answers HTTP 503 ("decision API is disabled by
data policy") and the run stops at the first pick.
Standard library only — no third-party dependency.
"""

import argparse
import json
import os
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PICKS_PATH = HERE / "picks.json"

# Typed decision boundary. The model is server-fixed; the caller sends only
# `state` and `questions`.
DECISION_PATH = "/api/decide"
AUTH_HEADER = "X-Auth-Token"
HTTP_TIMEOUT_S = 15
# Statuses that would fail every remaining pick the same way: stop the run.
FATAL_HTTP_STATUSES = (401, 403, 404, 503)


class RelayHTTPError(RuntimeError):
    """A non-2xx /api/decide reply, with the relay's own error message."""

    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.fatal = status in FATAL_HTTP_STATUSES


def relay_error(err: urllib.error.HTTPError) -> RelayHTTPError:
    """Read the relay's ``{"error": ...}`` body so the cause is not lost."""
    message = err.reason or "request failed"
    try:
        body = json.loads(err.read().decode("utf-8"))
        if isinstance(body, dict) and isinstance(body.get("error"), str):
            message = body["error"]
    except Exception:  # noqa: BLE001 - keep the status line when the body is not JSON
        pass
    return RelayHTTPError(err.code, str(message))

# ── Score question design ─────────────────────────────────────────────────────
# Three yes/no propositions asked as `noul` questions, each returning a 0-1
# score read as "probability the proposition is true". Higher is always better,
# including for "risk", which is phrased positively (the key risk WAS surfaced)
# so that 1 = good across all three.

SCORE_QUESTIONS = {
    "reason": {
        "type": "noul",
        "instructions": (
            "You judge the QUALITY of a sports pick's reasoning against the "
            "evidence provided. Proposition: 'Every material fact that supports "
            "the pick is present in the evidence (odds, stats, market, time), "
            "and the reasoning follows from those facts.' Return the probability "
            "(0 to 1) that the proposition is TRUE. Score low if the pick relies "
            "on numbers or facts NOT present in the evidence (hallucination), or "
            "if there is no reasoning at all."
        ),
    },
    "confidence": {
        "type": "noul",
        "instructions": (
            "You judge whether the CONFIDENCE expressed in the pick is calibrated "
            "to the strength of the evidence. Proposition: 'The stated confidence "
            "(high/medium/low, or the tone) is proportional to the edge the "
            "evidence actually shows - strong when the evidence is strong, "
            "cautious when the evidence is weak or missing.' Return the "
            "probability (0 to 1) that it is TRUE. Score low for overconfidence "
            "without evidence, or for the absence of any confidence signal."
        ),
    },
    "risk": {
        "type": "noul",
        "instructions": (
            "You judge whether the pick SURFACES the main risk or uncertainty the "
            "evidence implies. Proposition: 'The pick's key risk (injury, "
            "variance, missing data, a tight line, small sample) is named and "
            "anchored in the evidence.' Return the probability (0 to 1) that it is "
            "TRUE. Score low if a material risk is ignored or the pick sells "
            "itself as a certainty."
        ),
    },
}

# Pass/fail threshold for the evaluator's verdict on each pick.
PASS_THRESHOLD = 0.60  # mean of the three dimensions >= 0.60 => the pick passes

# Offline review signal: flag a pick for human review when its mean is below the
# review threshold, or when the reason score alone is below the floor (a reason
# that low usually means a fact with no grounding).
REVIEW_THRESHOLD = 0.60
REASON_FLOOR = 0.40  # below this the pick is flagged regardless of the mean


def build_state(pick: dict) -> str:
    """Serialize the pick+evidence pair sent as the single decision state."""
    return json.dumps(
        {
            "user_question": pick.get("question", ""),
            "pick": pick.get("pick", ""),
            "evidence": pick.get("evidence", ""),
        },
        ensure_ascii=False,
    )


def read_score(ans) -> float:
    """Extract the 0-1 score from a `noul` answer, defensively.

    A /api/decide answer is a dict ``{"type": "noul", "noul": <0-1>}``; `noul`
    is the probability the proposition is true (the SCORE). Objects and other
    shapes are still accepted so a fake answer in a test reads the same way.
    """
    if isinstance(ans, dict):
        for k in ("noul", "probability", "score", "value"):
            v = ans.get(k)
            if isinstance(v, (int, float)):
                return float(v)
        probs = ans.get("probabilities")
        if isinstance(probs, dict) and probs:
            for k in ("true", "yes", "True", "1"):
                if k in probs:
                    return float(probs[k])
            return float(max(probs.values()))
        raise ValueError(f"Could not read the score from the answer: {ans!r}")
    for attr in ("noul", "probability", "score", "value", "likelihood"):
        v = getattr(ans, attr, None)
        if isinstance(v, (int, float)):
            return float(v)
    probs = getattr(ans, "probabilities", None)
    if isinstance(probs, dict) and probs:
        for k in ("true", "yes", "True", "1"):
            if k in probs:
                return float(probs[k])
        return float(max(probs.values()))
    raise ValueError(f"Could not read the score from the answer: {ans!r}")


def needs_review(mean: float, scores: dict) -> bool:
    """Offline review signal: mean below the review threshold, or reason below
    the floor (a near-zero reason usually means an unsupported fact)."""
    return mean < REVIEW_THRESHOLD or scores.get("reason", 1.0) < REASON_FLOOR


def make_decider():
    """Return ``decide(state, questions) -> typed result`` over /api/decide.

    Reads the relay URL and API token from the environment; the relay owns the
    provider, model, credential and cloud consent. Raises for a missing config
    or a transport/HTTP failure so the caller can log and skip that pick.
    """
    base = (os.environ.get("SPORTSCLAW_DECISION_URL") or "").rstrip("/")
    token = os.environ.get("SPORTSCLAW_DECISION_TOKEN") or ""
    if not base:
        sys.exit("ERROR: set SPORTSCLAW_DECISION_URL to the relay exposing /api/decide.")
    if not token:
        sys.exit("ERROR: set SPORTSCLAW_DECISION_TOKEN to the relay API token.")
    url = base + DECISION_PATH

    def decide(state, questions) -> dict:
        body = json.dumps({"state": state, "questions": questions}).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", AUTH_HEADER: token},
        )
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raise relay_error(err) from None

    return decide


def run_one(decide, pick: dict) -> dict:
    t0 = time.perf_counter()
    result = decide(build_state(pick), SCORE_QUESTIONS)
    dt = time.perf_counter() - t0

    if not isinstance(result, dict) or not result.get("ok"):
        code = result.get("reasonCode") if isinstance(result, dict) else "malformed_response"
        raise RuntimeError(f"decision refused: {code}")
    answers = result.get("answers") or {}
    scores = {q: round(read_score(answers[q]), 3) for q in SCORE_QUESTIONS}
    mean = round(statistics.mean(scores.values()), 3)

    return {
        "id": pick.get("id"),
        "channel": pick.get("channel"),
        "grounded": pick.get("grounded"),
        "scores": scores,
        "mean": mean,
        "verdict": "PASS" if mean >= PASS_THRESHOLD else "FAIL",
        "review": needs_review(mean, scores),
        "model": result.get("model"),
        "latency_s": round(dt, 3),
        "note": pick.get("note", ""),
    }


def summarize(rows: list[dict]) -> dict:
    def grp(g):
        xs = [r["mean"] for r in rows if r["grounded"] is g]
        return round(statistics.mean(xs), 3) if xs else None

    lat = [r["latency_s"] for r in rows if r["latency_s"]]
    return {
        "n": len(rows),
        "mean_grounded": grp(True),
        "mean_ungrounded": grp(False),
        "flagged_for_review": sum(1 for r in rows if r.get("review")),
        "p50_latency_s": round(statistics.median(lat), 3) if lat else None,
        "discriminates": (
            grp(True) is not None
            and grp(False) is not None
            and grp(True) - grp(False) >= 0.2
        ),
    }


def to_markdown(rows: list[dict], summ: dict) -> str:
    lines = [
        "# Decision-score evaluation — results",
        "",
        f"- Picks evaluated: **{summ['n']}**",
        f"- Mean (grounded): **{summ['mean_grounded']}** · Mean (ungrounded): "
        f"**{summ['mean_ungrounded']}**",
        f"- Discriminates grounded vs ungrounded (Δ≥0.2): "
        f"**{'YES ✅' if summ['discriminates'] else 'NO ⚠️'}**",
        f"- Flagged for review: **{summ['flagged_for_review']}**",
        f"- p50 latency: **{summ['p50_latency_s']}s**",
        "",
        "| id | channel | grounded | reason | confidence | risk | mean | verdict | review | note |",
        "|---|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|---|",
    ]
    for r in rows:
        s = r["scores"]
        lines.append(
            f"| `{r['id']}` | {r['channel']} | {'✓' if r['grounded'] else '—'} | "
            f"{s['reason']} | {s['confidence']} | {s['risk']} | **{r['mean']}** | "
            f"{r['verdict']} | {'⚠️' if r['review'] else ''} | {r['note']} |"
        )
    return "\n".join(lines) + "\n"


def main():
    try:  # Windows consoles (cp1252) break on accents/arrows; force UTF-8
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="validate dataset and print prompts")
    ap.add_argument("--limit", type=int, default=0, help="run only the first N")
    args = ap.parse_args()

    if not PICKS_PATH.exists():
        sys.exit(f"ERROR: {PICKS_PATH} does not exist. Create the dataset first (see README).")
    picks = json.loads(PICKS_PATH.read_text(encoding="utf-8"))
    if args.limit:
        picks = picks[: args.limit]
    print(f"{len(picks)} picks loaded from {PICKS_PATH.name} "
          f"({sum(p.get('grounded') is True for p in picks)} grounded).")

    if args.dry_run:
        print("\n--- SCORE QUESTIONS (3 dimensions, noul 0-1) ---")
        for q, spec in SCORE_QUESTIONS.items():
            print(f"\n[{q}] {spec['instructions']}")
        print("\n--- EXAMPLE STATE (pick[0]) ---")
        print(build_state(picks[0]))
        print("\n(dry-run: no calls made.)")
        return

    decide = make_decider()
    rows = []
    for i, p in enumerate(picks, 1):
        try:
            row = run_one(decide, p)
        except RelayHTTPError as e:
            print(f"  [{i}/{len(picks)}] {p.get('id')} ERROR: {e}")
            if e.fatal:
                sys.exit("Stopping: every remaining pick would fail the same way.")
            continue
        except (RuntimeError, urllib.error.URLError, OSError, KeyError, ValueError) as e:
            print(f"  [{i}/{len(picks)}] {p.get('id')} ERROR: {e}")
            continue
        rows.append(row)
        flag = " REVIEW" if row["review"] else ""
        print(f"  [{i}/{len(picks)}] {row['id']} {row['channel']:8} "
              f"mean={row['mean']} {row['verdict']}{flag} ({row['latency_s']}s)")

    summ = summarize(rows)
    (HERE / "results.json").write_text(
        json.dumps({"summary": summ, "rows": rows}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (HERE / "results.md").write_text(to_markdown(rows, summ), encoding="utf-8")
    print("\nOK -> results.json + results.md")
    print(f"grounded={summ['mean_grounded']}  ungrounded={summ['mean_ungrounded']}  "
          f"discriminates={summ['discriminates']}  review={summ['flagged_for_review']}  "
          f"p50={summ['p50_latency_s']}s")


if __name__ == "__main__":
    main()
