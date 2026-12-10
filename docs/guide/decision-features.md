# Decision features

Several parts of SportsClaw can hand a small, bounded question to a [decision provider](./decision-providers.md)
instead of a rule or a full model call: is this alert worth sending, which sport is this about, which legs
does this slip change apply to. A decision call returns probabilities over options the engine supplied, in
about a third of a second.

This page lists every such feature, what it sends, how to turn it on, and which ones we run.

## Why they are off by default

- **They send content to a third party.** Each call goes to TypeSafe (Jev) or Google (Gemini Decisions). The
  engine sends nothing until the operator sets that feature's data policy to `cloud_allowed`.
- **They add calls to live traffic,** and some change what a user receives. Those start in `shadow`: the
  decision is made and logged, and nothing else changes.

Web search is the exception: its decision calls (the data-tools-first gate, the page screen) run whenever a
decision key is present. See [Web Search](../advanced/web-search.md).

## Keys

| Provider | Value | Key |
|---|---|---|
| Gemini Decisions | `gemini` | `GEMINI_API_KEY`, else `GOOGLE_GENERATIVE_AI_API_KEY` |
| TypeSafe Jev | `jev` | `TYPESAFE_API_KEY` |

Values are lowercase and matched exactly: `Gemini` turns the feature off.

## The features

| Feature | What it decides | Sends | Modes |
|---|---|---|---|
| Alert worthiness | Whether a score event is worth interrupting a fan for | Public game data: sport, teams, score, event type, clock text | `shadow`, `gate` |
| Watch decisions | Which alert candidate matches a "ping me if ..." request | The request text, its locale, the candidate labels | on / off |
| Slip decisions | Which legs a requested slip change applies to | Short descriptions of the current and extracted legs | on / off |
| Turn triage | Several yes/no facts about a turn (betting, live game, follow-up, wants a visual, quick lookup ...) | The message and up to three earlier user messages | `shadow`, or `lanes`: a confident quick lookup answers with `SPORTSCLAW_QUICK_THINKING_BUDGET` (default 1024) thinking tokens |
| Image triage | What an attached image is (bet slip, scoreboard, standings ...) and its sport | The image | `shadow` only, Gemini only |
| Skill routing | Which sport skills a request needs | The request text and the skill list | on / off |
| Evidence verifier | Whether the answer's claims are supported by the tool output | The draft, the question and the tool output | on / off |
| Reply language | The reply language for a message that shows none ("Ok?") | The message and up to three earlier user messages | on / off |
| Web escalation | Whether a first answer is complete, before a second pass with the web tools | The question and the answer | on / off |

Kickoffs and finals are never held by the alert gate, and it delivers the alert whenever the decision cannot
be made.

## What we run

```bash
# Score alerts
SPORTSCLAW_ALERT_DECISION=gate
SPORTSCLAW_ALERT_DECISION_PROVIDER=gemini
SPORTSCLAW_ALERT_DECISION_DATA_POLICY=cloud_allowed

# Watch conditions
SPORTSCLAW_WATCH_INTENT_ENABLED=true
SPORTSCLAW_WATCH_JEV_ENABLED=true
SPORTSCLAW_WATCH_DECISION_PROVIDER=gemini
SPORTSCLAW_WATCH_JEV_DATA_POLICY=cloud_allowed

# Bet slips
SPORTSCLAW_SLIP_ENABLED=true
SPORTSCLAW_SLIP_DECISION_PROVIDER=gemini
SPORTSCLAW_SLIP_JEV_DATA_POLICY=cloud_allowed

# Turn and image triage (log only)
SPORTSCLAW_TURN_TRIAGE=shadow
SPORTSCLAW_TURN_TRIAGE_PROVIDER=gemini
SPORTSCLAW_TURN_TRIAGE_DATA_POLICY=cloud_allowed
SPORTSCLAW_MEDIA_TRIAGE=shadow
SPORTSCLAW_MEDIA_TRIAGE_DATA_POLICY=cloud_allowed
```

The same block is in `docker/relay/k8s/overlays/example/config.env`. More on each:
[watch decisions](./jev-watch-decisions.md), [persistent slips](./persistent-slips.md).

The alert gate holds events scored below 1.5 on a 0–4 scale. That threshold came from a small set of
example moments; run `shadow` first if you want to set it from your own mute and opt-out data.

## What we leave off, and why

**Skill routing on a decision model** (`SPORTSCLAW_ROUTING_PROVIDER=gemini`,
`SPORTSCLAW_ROUTING_DATA_POLICY=cloud_allowed`). It saves the routing model call, about two seconds, and
routed ordinary questions correctly. On a question whose answer is only on the web (an award vote count), it
added the `news` skill; the model then called news tools 18 to 25 times and never searched, giving one
correct answer, one wrong and one refusal in three runs. The default router picked the league skill alone and
the model searched and answered correctly both times. See [capability routing](./capability-routing.md).

**Evidence verifier on a decision model** (`SPORTSCLAW_EVIDENCE_VERIFIER=gemini`). Answer verification
already runs by default on the main model; this setting swaps the checker. The decision checker refuses
evidence larger than its request limit (`request_too_large`) and the draft then ships unverified, and it
only reads tools listed one by one in `SPORTSCLAW_EVIDENCE_PUBLIC_TOOLS`, a list that changes with every
sports-skills release. See [evidence verification](./jev-evidence-verifier.md).

**Reply language** (`SPORTSCLAW_REPLY_LANGUAGE_PROVIDER`). It needs the user's earlier messages, which the
Telegram and Discord listeners load after it runs, so it has no effect there yet.

**Web escalation** (`SPORTSCLAW_WEB_SEARCH=escalate`). The second pass does not yet cleanly replace the
first in the conversation history. The default `on` mode keeps data tools first with a lighter check.
