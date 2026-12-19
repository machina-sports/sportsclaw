# Relay integration contract

Queries (`POST /api/query`, `POST /api/query/sync`) and `GET /api/capabilities`
require `X-Auth-Token` matching `AGENTS_API_TOKEN`, including automatic agent
selection. Missing server configuration returns 503; missing/invalid caller
credentials return 401. Health remains public. Configure caller credentials
before upgrading an older deployment that accepted anonymous queries.

`history_mode` accepts `engine` (default) or `caller`. Caller mode means the
caller supplies the transcript with its prompt. The engine does not restore or
append its thread/session transcript or daily conversation log, and starts each
run with a fresh conversation. Durable context, editorial strategy, profile,
reflections and consolidated knowledge remain available. `user_id` still scopes
that durable memory. The CLI equivalent is `--history-mode caller`.

Caller-managed conversations, custom system prompts, and configured MCP pods
bypass the standalone onboarding shortcut. Their questions go through the
engine and its actual tools; phrases such as "licensed feed" in quoted history
cannot trigger a canned premium/setup response. This does not enable YOLO mode,
change MCP allowlists, grant write access, or bypass operator approvals.

On SIGTERM the relay stops listening and lets active requests finish, including
the final NDJSON response. The drain budget is `RELAY_QUERY_QUEUE_SECONDS` +
`RELAY_MAX_QUERY_TIMEOUT` + 10 seconds (355 seconds by default). Keep the pod's
`terminationGracePeriodSeconds` at least 15 seconds above this when changing
limits. An idle relay need not wait out the budget. Client disconnects still
cancel queries; a missing final response does not mean a run is safe to replay.

Queries accept a nonempty prompt of at most 20,000 characters. `timeout` must be
an integer from 1 through `RELAY_MAX_QUERY_TIMEOUT` (default 300 seconds).
`RELAY_TIMEOUT` defaults to 180 seconds. `RELAY_MAX_QUERY_CONCURRENCY` defaults
to 4. Past it, a query waits in line, first come first served, for a free slot:
at most `RELAY_QUERY_QUEUE_MAX` (default 16) wait, each for at most
`RELAY_QUERY_QUEUE_SECONDS` (default 45). A full line or a wait that runs out
returns 429 without launching a child; 0 for either setting restores the
immediate 429. The wait counts toward the caller's own deadline. Limits
are per relay instance, not distributed quotas. Responses are bounded to 32 MiB;
stderr is concurrently drained with only 64 KiB retained internally. Cancellation
or timeout kills the isolated subprocess group and reaps its leader. Remote work
already accepted by another service is not undone by local process termination.

Both query routes accept two optional per-run limits. `tools: "none"` offers
the model no tools at all (no data, MCP, web or built-in tools, and no routing
call), so it answers from the prompt, system prompt and history alone. Use it
for short plan or routing answers. It cannot be combined with `slip`, `artifact`
or `market`, which need their output tools. `max_turns` caps the run's model
steps at an integer from 1 through `RELAY_MAX_QUERY_TURNS` (default and maximum
25, the engine's own limit). A low cap can end a data run before it answers.
Omitting both keeps the default run. The CLI equivalents are `--no-tools` and
`--max-turns <n>`. Capabilities advertise them under `query` as
`tools: ["none"]` and `max_turns`.

`GET /api/capabilities` reports protocol version `1.0`, package engine version,
build revision, installed skill names, configured per-server MCP allowlists,
supported history modes, and query limits. A null `allowed_tools` with policy
`all_discovered` denotes unrestricted discovery, not an empty tool list. This is
configured policy, not a claim that every downstream server is healthy. Discovery
failure returns 503. Tokens, headers, URLs and other credentials are excluded.
Container builds should set `SPORTSCLAW_BUILD_REVISION`; release CI supplies its
commit automatically.

`POST /api/query/sync` accepts an opt-in `steps: {"contract": "run-steps-v1"}`, advertised in
capabilities as `steps_contract`. A successful response then carries
`steps: {contract, steps: [{toolName, skillName, durationMs, success}]}`: one entry per finished
tool call, in the order they finished, at most 50. The relay builds it from the engine's
`tool_finish` progress events and never copies a tool's input, output or error text. An empty
list means no valid completion event was observed. A request without `steps` gets the same response keys as
before. `/api/query` refuses it, because the stream already carries every progress event.

`POST /api/query/sync` also accepts an opt-in `progress: {"contract": "run-progress-v1"}`, advertised
in capabilities as `progress_contract`. The route then answers `200` with `application/x-ndjson`
(and `X-Accel-Buffering: no`) instead of one JSON body: progress lines while the run goes, a
`{"type": "heartbeat"}` line at least every 10 seconds while nothing else happens, and exactly one
last line `{"type": "response", "http_status": <status>, "body": <the plain sync body>}`. Every
other contract (caller history, slip, artifact, market, steps) is acknowledged in that body exactly
as on the plain route. A caller that loses the stream before the response line knows nothing about
the outcome. Progress lines are `{"type": "progress", "stage", "at_ms"}` with `stage` one of
`started`, `memory`, `routing`, `thinking`, `tool_start` (plus `tool`, `skill`), `tool_finish` (plus
`tool`, `skill`, `ms`, `ok`) and `writing`. `at_ms` counts from the relay's spawn of the run. They
carry no prompt, tool input or output, error text, agent or model name. Every sync run also logs one
`sync: timing` line with the same stage times and its tool count, so slow answers can be measured.

`progress: {"contract": "run-progress-v2"}` is v1 plus the answer text as the model writes it.
Capabilities list every accepted version in `progress_contracts` (`progress_contract` stays `v1`).
The relay runs the engine with `--stream-text`, and the stream gains
`{"type": "text", "step", "delta"}` lines (coalesced by the engine to about one every 60 ms) and
`{"type": "text_reset"}` lines. `step` counts model calls in the tool loop from 0: text from a step
that ended in tool calls is a preamble, so a line with a new `step` starts a new draft, and
`text_reset` (a retried model call) clears it. The draft is a preview only: evidence and fact-check
passes may still rewrite the answer, so the `response` line's body is always the answer to keep.
Text lines go to the caller only; the timing log adds `first_text_ms` and `text_chars`, never text.
The engine side is `RunOptions.streamText` (`text_delta` and `text_reset` progress events), or
`sportsclaw --json --stream-text` from the CLI.
