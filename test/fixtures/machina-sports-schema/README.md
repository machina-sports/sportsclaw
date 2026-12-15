# Machina Sports Schema envelopes

Real output of the released schema, for `test/machina-sports-schema.test.mjs`. Nothing here is
written by hand, and nothing in this repository computes a schema id.

- `sports-skills-espn-soccer-envelope.json`: the cross-repository reference envelope, copied
  byte for byte from `sports-skills` (`tests/fixtures/canonical/`). Its sha256 is recorded in
  that repository's `REFERENCE-CONTRACT.json`, and the test checks it.
- `nba-synthetic-envelope.json`: what `sports_skills.canonical.canonicalize_nba_event`
  (sports-skills 0.40.4) returns for the stand-in game in `nba-synthetic-native.json`. It is the
  fixture with play-by-play actions.

Names, ids and scores in both are stand-ins.

`kalshi-canonical.json` is a separate, recorded PSG–Barcelona example copied from
`sports-skills/tests/fixtures/ucl_market_links/`. The offline script
`scripts/market_event.py` in that repository joins the resolved UCL comparison
to the ESPN scoreboard. Use `readMarketCardEvent(card, context)` for a local
association with the synthetic card in `../kalshi-turn-v1.json`. Keep the event
and its prototype-only rights outside the hosted turn. The card's price is
synthetic and Kalshi's occurrence timestamp does not establish kickoff.

`golf-market.json` is the synthetic PGA output verified in sports-skills by
`tests/test_market_event.py`. It exercises the schema's individual players,
a single two-outcome Polymarket contract and a non-ESPN provider namespace.
