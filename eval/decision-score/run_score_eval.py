#!/usr/bin/env python3
"""Decision-score evaluation for sports picks.

Scores the REASON, CONFIDENCE and RISK of each pick against the evidence the
pick itself carried, using Gemini Decisions (`gemini-decision-1`). The three
propositions are asked as `noul` questions in a single call, each returning a
0-1 score (higher is better). A pick passes when the mean of the three is at
least ``PASS_THRESHOLD``.

Input:  picks.json  (an array of pick objects; see picks.sample.json)
Output: results.json + results.md  (per-pick table, pass/fail, latency, cost)

Usage:
    export GEMINI_API_KEY=...          # or GOOGLE_API_KEY (your AI Studio key)
    python run_score_eval.py           # run the whole dataset
    python run_score_eval.py --dry-run # validate the dataset and print prompts
    python run_score_eval.py --limit 5 # run only the first 5 (quick check)

Requires: pip install google-genai
"""

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PICKS_PATH = HERE / "picks.json"
MODEL = "gemini-decision-1"

# Reference AI Studio price for the family; adjust to the real account price.
# Cost is computed from the real input-token count when available, with a flat
# per-call fallback otherwise.
USD_PER_1K_INPUT_TOKENS = 0.0001  # conservative; replace with the real price
FALLBACK_USD_PER_CALL = 0.0001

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


def build_input(pick: dict) -> str:
    """Serialize the pick+evidence pair sent as the single call input."""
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

    The real shape is NoulAnswer(confidence=.., noul=.., type='noul'): `noul` is
    the probability the proposition is true (the SCORE); `confidence` is the
    model's self-confidence in its answer (read separately by read_confidence).
    """
    for attr in ("noul", "probability", "score", "value", "likelihood"):
        v = getattr(ans, attr, None)
        if isinstance(v, (int, float)):
            return float(v)
    probs = getattr(ans, "probabilities", None)
    if isinstance(probs, dict):
        for k in ("true", "yes", "True", "1"):
            if k in probs:
                return float(probs[k])
        # otherwise, take the largest
        if probs:
            return float(max(probs.values()))
    # last resort: a raw dict
    if isinstance(ans, dict):
        for k in ("probability", "score", "value"):
            if k in ans:
                return float(ans[k])
    raise ValueError(f"Could not read the score from the answer: {ans!r}")


def read_confidence(ans):
    """The model's self-confidence in its own answer (0-1), if exposed."""
    v = getattr(ans, "confidence", None)
    return float(v) if isinstance(v, (int, float)) else None


def needs_review(mean: float, scores: dict) -> bool:
    """Offline review signal: mean below the review threshold, or reason below
    the floor (a near-zero reason usually means an unsupported fact)."""
    return mean < REVIEW_THRESHOLD or scores.get("reason", 1.0) < REASON_FLOOR


def make_client():
    key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
    if not key:
        sys.exit("ERROR: set GEMINI_API_KEY (or GOOGLE_API_KEY) to your AI Studio key.")
    from google import genai  # late import so --dry-run runs without the lib

    return genai.Client(api_key=key, http_options={"api_version": "v1beta"})


def run_one(client, pick: dict) -> dict:
    t0 = time.perf_counter()
    r = client.decisions.create(
        model=MODEL,
        input=[{"type": "text", "text": build_input(pick)}],
        questions=SCORE_QUESTIONS,
    )
    dt = time.perf_counter() - t0

    scores = {q: round(read_score(r.answers[q]), 3) for q in SCORE_QUESTIONS}
    confs = {q: read_confidence(r.answers[q]) for q in SCORE_QUESTIONS}
    confs_vals = [c for c in confs.values() if c is not None]
    mean = round(statistics.mean(scores.values()), 3)
    in_tok = getattr(getattr(r, "usage", None), "total_input_tokens", None)
    cost = (in_tok / 1000 * USD_PER_1K_INPUT_TOKENS) if in_tok else FALLBACK_USD_PER_CALL

    return {
        "id": pick.get("id"),
        "channel": pick.get("channel"),
        "grounded": pick.get("grounded"),
        "scores": scores,
        "mean": mean,
        "model_confidence": round(statistics.mean(confs_vals), 3) if confs_vals else None,
        "verdict": "PASS" if mean >= PASS_THRESHOLD else "FAIL",
        "review": needs_review(mean, scores),
        "latency_s": round(dt, 3),
        "input_tokens": in_tok,
        "cost_usd": round(cost, 6),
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
        "total_cost_usd": round(sum(r["cost_usd"] for r in rows), 5),
        "discrimina": (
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
        f"**{'YES ✅' if summ['discrimina'] else 'NO ⚠️'}**",
        f"- Flagged for review: **{summ['flagged_for_review']}**",
        f"- p50 latency: **{summ['p50_latency_s']}s** · total cost: "
        f"**US${summ['total_cost_usd']}**",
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
        print("\n--- EXAMPLE INPUT (pick[0]) ---")
        print(build_input(picks[0]))
        print("\n(dry-run: no calls made.)")
        return

    client = make_client()
    rows = []
    for i, p in enumerate(picks, 1):
        try:
            row = run_one(client, p)
        except Exception as e:  # noqa: BLE001 — keep going and log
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
          f"discrimina={summ['discrimina']}  review={summ['flagged_for_review']}  "
          f"p50={summ['p50_latency_s']}s  cost=US${summ['total_cost_usd']}")


if __name__ == "__main__":
    main()
