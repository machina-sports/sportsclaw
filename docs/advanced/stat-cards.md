# Stat trend cards (`stat-turn-v1`)

A caller can let one run return **up to two recent-games charts** beside the answer text: one
player's last games in one stat (or a sum of up to three stats), optionally against a line, so
an app can draw "last 5 / 10 / 20" bars and a hit rate.

Every game value and date on a card is copied by code from a game-log tool result the run really
received. The model only chooses the player (by the `player_id` of a game log it fetched) and the
stat columns, through the `cite_stat_trend` tool. A line is accepted only when the same number is
in the user's own message (`lineSource: "question"`) or in a prediction-market or odds tool result
of the run (`lineSource: "market"`).

Without the opt-in, nothing changes: no `cite_stat_trend` tool, no prompt section, nothing
recorded, and no new field on the result line.

## Wire

```text
StatTurnInput   { contract: "stat-turn-v1", nonce }
StatTurnResult  { contract: "stat-turn-v1", nonce, cards: stat-card-v1[0..2], reasonCode: "denied" | null }
stat-card-v1    { contract: "stat-card-v1", player, playerId, stats: [key] (1..3), statLabel,
                  line | null, lineSource: "question" | "market" | null,
                  games: [{ gameId, date, opponent | null, homeAway | null, value }] (3..20, oldest first),
                  source: "espn" | "nba-stats", readAt }
```

- `games` are the latest games of one game-log result, in date order. Games where any of the
  chosen columns is missing are left out, and so are ESPN's bench rows (`empty_stat_line`).
- A result fetched with `limit` counts only when it was sorted by `game_date`, newest first: a log
  sorted by a stat and cut could hold any games, so it is never charted.
- `date` is the game's date (`YYYY-MM-DD`), so a chart never depends on a season label (ESPN files
  NBA and NHL seasons under the end year, NBA.com under the start year).
- `readAt` is when the engine received the game-log result.
- Exact keys everywhere, like the market cards.

## Using it

- Library: `engine.run(prompt, { historyMode: "caller", history, stat: { contract: "stat-turn-v1", nonce }, onStatResult })`.
- CLI: put `stat` beside `history` on `--history-stdin`; the result line carries `stat`.
- Relay: send `stat` on `/api/query/sync` with caller history. The server must have
  `SPORTSCLAW_STAT_CARDS_ENABLED=true`; a request body can never enable it. Capabilities list
  `stat_contract` when it is on. See [`docker/relay/stat_contract.py`](../../docker/relay/stat_contract.py).
