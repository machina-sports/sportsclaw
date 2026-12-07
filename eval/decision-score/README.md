# Decision-score evaluation

An offline harness that scores the quality of a sports pick's reasoning against
the evidence the pick carried. It uses Gemini Decisions (`gemini-decision-1`) to
ask three `noul` propositions in a single call and reads each back as a 0-1
score (higher is better).

## The three dimensions

- **reason** — every material fact that supports the pick is present in the
  evidence, and the reasoning follows from those facts (low = hallucination or
  no reasoning).
- **confidence** — the stated confidence is calibrated to the strength of the
  evidence (low = overconfidence without support, or no confidence signal).
- **risk** — the key risk the evidence implies is named and anchored (low = a
  material risk ignored, or the pick sold as a certainty).

All three are phrased so that **1 = good**. A pick's verdict is `PASS` when the
mean of the three is at least `0.60` (`PASS_THRESHOLD`).

## Offline review signal

Each pick is also flagged for human review when **mean < 0.60** *or*
**reason < 0.40** (a reason that low usually means a fact with no grounding).
`run_one` sets a `review` boolean per pick; `summarize` reports
`flagged_for_review`, and the Markdown table marks flagged rows with ⚠️.

## Running it

```bash
pip install google-genai
export GEMINI_API_KEY=...        # or GOOGLE_API_KEY (your AI Studio key)

# 1) Smoke test without spending a call: validate the dataset + print the prompts
python run_score_eval.py --dry-run

# 2) Run the illustrative sample to check the wiring end to end:
cp picks.sample.json picks.json
python run_score_eval.py

# 3) Replace picks.json with the real dataset and run again:
python run_score_eval.py
```

Outputs: `results.json` + `results.md` (per-pick table, pass/fail, the review
flag, grounded vs ungrounded means, p50 latency, cost).

## The dataset (`picks.json`)

An array of objects (see `picks.sample.json` for the exact shape):
`id · channel · date · question · pick · evidence · grounded · note`.

`picks.sample.json` is **illustrative and synthetic** — it exists only to
validate the script. The real dataset (`picks.json`) and the run outputs
(`results.json`, `results.md`) are git-ignored and must not be committed.

## Tests

```bash
python -m pytest eval/decision-score/ -q
```

The tests are fully offline (no network, no `google-genai`): they cover
`summarize`, the `review` flag, and the defensive `read_score`.
