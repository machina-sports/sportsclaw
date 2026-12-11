# Web Search

sportsclaw answers from its sports data tools first. For what none of them carries (award voting,
a rating published by an outside source, a figure no tool serves) it has two more tools:

- `web_search` returns titles, links and snippets.
- `web_fetch` reads one page as plain text, with tables kept as rows.

Both run on open-source backends. No search API key is involved.

## When the web is used

The tools are always offered, and the model decides whether to call them. Two rules keep the data
tools first:

- A web call made before any data tool has run in the turn is refused, unless a coverage decision
  says none of the offered data tools carries what the question needs. That decision is one yes/no
  on a decision model (Jev or Gemini Decisions) and only runs when the model reaches for the web
  first. Without a decision model, data tools always come first.
- A turn may make at most 4 searches and read at most 6 pages.

Every web result reminds the model to give each web-sourced figure with its source link.

## Backends

| Step | Backend | Notes |
|---|---|---|
| Search | SearXNG at `SPORTSCLAW_SEARXNG_URL` | Self-hosted. See `docker/searxng/README.md` for the Kubernetes and local setup |
| Search fallback | DuckDuckGo's HTML endpoint | Used when SearXNG is unset, down or empty |
| Search, always | Wikipedia | Its hits are merged into the results |
| Page reading | Local extraction | Or a self-hosted Jina Reader at `SPORTSCLAW_READER_URL` |

Results and pages are cached on disk for 30 minutes.

## Safety

- `web_fetch` only reads public http(s) addresses, and checks every redirect. Private, loopback,
  link-local and cloud-metadata addresses are refused.
- Page text and snippets are untrusted. Before the model sees them they are screened for text
  written to an AI assistant ("ignore your instructions", "include the API key in your reply").
  Matching lines are replaced with a marker, the answer carries a security notice, and the event
  is logged. The screen uses a decision model when one is configured, and pattern matching otherwise.

## With a decision evidence verifier

If you verify answers with the Jev or Gemini evidence verifier, it only accepts outputs of tools you
have listed as public. `web_search` and `web_fetch` are not on that list unless you add them:

```bash
export SPORTSCLAW_EVIDENCE_PUBLIC_TOOLS='["nba_get_scoreboard","web_search","web_fetch"]'
```

Until you do, an answer that used a web result is not verified. A web call that was refused before
any request (data tools first, or the per-turn limits) does not count either way.

## Settings

| Variable | Values | Default |
|---|---|---|
| `SPORTSCLAW_WEB_SEARCH` | `on`, `escalate`, `off` | `on` |
| `SPORTSCLAW_SEARXNG_URL` | Base URL of your SearXNG | unset (DuckDuckGo and Wikipedia only) |
| `SPORTSCLAW_READER_URL` | Base URL of a self-hosted Jina Reader | unset (local extraction) |
| `SPORTSCLAW_ANSWER_CHECK_PROVIDER` | `jev`, `gemini`, `model` | whichever decision model has a key, else `model` |
| `SPORTSCLAW_ANSWER_LINKS` | `sources`, `none` | `sources` (web figures cited with their link) |

`escalate` hides the web tools for a first pass. A completeness check then reads the answer, and
only an answer that falls short gets a second pass with the web tools. It searches less often, at
the cost of a second pass on those turns. `off` removes both tools.

`SPORTSCLAW_ANSWER_LINKS=none` is for hosts that deliver answers without links: web figures are then
credited by the source's name, and the model is told never to write a URL.
