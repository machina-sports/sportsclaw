# Decision-score evaluation

An offline harness that scores the quality of a sports pick's reasoning against
the evidence the pick carried. It asks three `noul` propositions in a single
decision call and reads each back as a 0-1 score (higher is better).

Decisions go through the relay's typed decision boundary (`POST /api/decide`),
never a raw model call: the relay owns the provider, model, credential, cloud
consent and deadline. This harness holds no model key — only the relay URL and
the relay API token. It has no third-party dependency (standard library only).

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

The relay must expose `/api/decide` with cloud egress opted in
(`SPORTSCLAW_DECISION_DATA_POLICY=cloud_allowed`); otherwise the relay answers
HTTP 503 ("decision API is disabled by data policy") and the run stops at the
first pick, as it does for a bad token (401/403) or a relay without the route (404).

```bash
export SPORTSCLAW_DECISION_URL=https://<relay-host>   # relay exposing /api/decide
export SPORTSCLAW_DECISION_TOKEN=...                  # relay API token (sent as X-Auth-Token)

# 1) Smoke test without any call: validate the dataset + print the prompts
python run_score_eval.py --dry-run

# 2) Run the illustrative sample to check the wiring end to end:
cp picks.sample.json picks.json
python run_score_eval.py

# 3) Replace picks.json with the real dataset and run again:
python run_score_eval.py
```

Outputs: `results.json` + `results.md` (per-pick table, pass/fail, the review
flag, grounded vs ungrounded means, p50 latency).

## The dataset (`picks.json`)

An array of objects (see `picks.sample.json` for the exact shape):
`id · channel · date · question · pick · evidence · grounded · note`.

`picks.sample.json` is **illustrative and synthetic** — it exists only to
validate the script. The real dataset (`picks.json`) and the run outputs
(`results.json`, `results.md`) are git-ignored and must not be committed.

## Tests

```bash
python3 -m unittest discover -s eval/decision-score -p 'test_*.py'
```

The tests are fully offline (no network, no model call): `run_one` is driven
with a fake decider, and they cover `read_score`, the `review` flag,
`summarize` and `build_state`.
