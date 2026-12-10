# Model availability: AI Gateway and Gemini fallback

Two opt-in ways to keep answering when a model is overloaded (HTTP 503 "high
demand", 429, or calls that stall). Both are off unless their env is set.

## Vercel AI Gateway transport

Routes the `google`, `anthropic` and `openai` providers through Vercel AI
Gateway. The engine keeps its provider, so provider-specific options (for
example Gemini `thinkingConfig`) are forwarded unchanged; only the transport
changes. The model becomes `<provider>/<model>` on the gateway.

| Env | Meaning |
| --- | --- |
| `SPORTSCLAW_LLM_GATEWAY=vercel` | Turn the gateway on. |
| `AI_GATEWAY_API_KEY` | Gateway key. If missing, the engine warns once on stderr and calls the provider directly. |
| `SPORTSCLAW_GATEWAY_FALLBACK_MODELS` | Comma list tried in order when the primary model fails, sent as `providerOptions.gateway.models`. A bare id gets the primary's provider prefix (`gemini-x` → `google/gemini-x`). |
| `SPORTSCLAW_GATEWAY_PROVIDER_ORDER` | Comma list of gateway providers tried per model, sent as `providerOptions.gateway.order` (e.g. `vertex,google`). |
| `SPORTSCLAW_GATEWAY_BASE_URL` | Override the gateway endpoint. |

Per-call `providerOptions.gateway` values win over the env defaults. Claude Code
OAuth and a self-hosted `OPENAI_BASE_URL` keep their direct paths.

Example:

```sh
SPORTSCLAW_PROVIDER=google
SPORTSCLAW_MODEL=gemini-4-hydrogen
SPORTSCLAW_LLM_GATEWAY=vercel
AI_GATEWAY_API_KEY=...            # from your secret store
SPORTSCLAW_GATEWAY_FALLBACK_MODELS=gemini-3.8-flash,anthropic/<claude-model>
SPORTSCLAW_GATEWAY_PROVIDER_ORDER=vertex,google
```

## AI Gateway as the only provider

`SPORTSCLAW_PROVIDER=gateway` runs every model call on Vercel AI Gateway with one
key, including open-weight models that have no provider of their own here.
`SPORTSCLAW_MODEL` is a full gateway id (`creator/model`, e.g.
`deepseek/deepseek-v4.1-flash-1017`). The default is
`deepseek/deepseek-v4.1-flash-1017`.

| Env | Meaning |
| --- | --- |
| `SPORTSCLAW_PROVIDER=gateway` | Use the gateway for the main model. Also turns on the gateway transport for roles still set to `google`, `anthropic` or `openai`. |
| `AI_GATEWAY_API_KEY` | Required. Without it the engine fails at start-up with a clear message (there is no direct provider to fall back to). |
| `SPORTSCLAW_GATEWAY_FALLBACK_MODELS` | Full `creator/model` ids tried in order when the primary fails. Bare ids are ignored for this provider. |
| `SPORTSCLAW_GATEWAY_PROVIDER_ORDER` | Serving providers to try per model, e.g. `cerebras,groq`. |

Reasoning: the thinking budget is sent as one entry per creator namespace
(`anthropic`, `openai`, `google`); the serving provider reads its own. Open-weight
models keep their provider's default reasoning, because AI SDK 6 has no shared
reasoning option. Pick a non-reasoning model or variant where latency matters.

### Decisions on the gateway

With `SPORTSCLAW_LLM_GATEWAY=vercel` or `SPORTSCLAW_PROVIDER=gateway`, and
`AI_GATEWAY_API_KEY` set, every decision client (Jev and Gemini) sends its
request to the gateway's TypeSafe-compatible endpoint
(`https://ai-gateway.vercel.sh/typesafe/v1/systemone`) with the gateway key.
Callers and the `*_PROVIDER` settings do not change. `TYPESAFE_API_KEY` and
`GEMINI_API_KEY` are not used on this route.

| Env | Meaning |
| --- | --- |
| `SPORTSCLAW_GATEWAY_DECISION_MODEL` | One model for every decision, e.g. `typesafe-ai/jev-1.14.0`. Unset: each client keeps its model under the gateway prefix (`jev-1.14.0` → `typesafe-ai/jev-1.14.0`, `gemini-decision-1` → `google/gemini-decision-1`). |
| `SPORTSCLAW_GATEWAY_DECISION_FALLBACK_MODELS` | `creator/model` ids tried when the primary fails, sent as `providerOptions.gateway.models`. |

Images and video are not sent on this route; such a decision returns
`media_unsupported` and the caller's fallback applies.

Example:

```sh
SPORTSCLAW_PROVIDER=gateway
SPORTSCLAW_MODEL=deepseek/deepseek-v4.1-flash-1017
SPORTSCLAW_LLM_GATEWAY=vercel
AI_GATEWAY_API_KEY=...            # from your secret store
SPORTSCLAW_GATEWAY_FALLBACK_MODELS=openai/gpt-oss-120b,anthropic/claude-haiku-5.5
SPORTSCLAW_GATEWAY_DECISION_MODEL=typesafe-ai/jev-1.14.0
SPORTSCLAW_GATEWAY_DECISION_FALLBACK_MODELS=google/gemini-decision-1
```

## Direct Gemini fallback (no gateway)

For the `google` provider called directly. On 503/429/500 or a timed-out
attempt, the same request is replayed against the next model in the list.

| Env | Meaning |
| --- | --- |
| `SPORTSCLAW_GOOGLE_FALLBACK_MODELS` | Comma list of Gemini model ids tried in order. |
| `SPORTSCLAW_GOOGLE_ATTEMPT_TIMEOUT_MS` | Per-attempt bound to response headers (default 45000 when fallbacks are set). |

When the gateway is on, it handles fallback and this wrapper is not used.

## Diagnosing slow or timed-out answers

If runs sit in the first model call (no tool events) and then time out, check
the model's capacity before the engine:

1. Run `scripts/gemini-capacity-probe.py` where the engine runs, with the same
   key and network. It calls the Google Gemini API **directly** at a fixed URL
   (it does not go through the AI Gateway and has no base-URL override, so it
   says nothing about gateway routing). It does not follow redirects, so the key
   is only ever sent to that URL.

   | Env | Meaning |
   | --- | --- |
   | `GOOGLE_GENERATIVE_AI_API_KEY` | Required, must be non-empty. Never printed. |
   | `PROBE_MODELS` | 1–4 comma-separated model IDs (`a-z 0-9 . -`). Defaults to `SPORTSCLAW_MODEL` or `gemini-flash-latest`. |
   | `PROBE_CONCURRENCY` | Calls in flight per model, integer 1–8. Default 1. |
   | `PROBE_REPEAT` | Input size as phrase repeats, 1–4000. Default 50 (a few hundred tokens); 4000 is about 48k tokens. |
   | `PROBE_TIMEOUT_S` | Socket timeout per operation, 5–120. Default 60. |

   The default is one small sequential call per model. For a wider comparison,
   keep the input fixed and change only concurrency, for example
   `PROBE_REPEAT=4000 PROBE_CONCURRENCY=1` then `PROBE_REPEAT=4000
   PROBE_CONCURRENCY=4`, same models, run back to back.

2. Read the output. Each call prints `status/hdr=…/done=…`:
   - `hdr` is time to response headers; `done` is time to the full response.
     Only `hdr` is comparable with `SPORTSCLAW_GOOGLE_ATTEMPT_TIMEOUT_MS`,
     which bounds the wait for headers per attempt; `done` also includes body
     transfer and is not what that budget measures.
   - `ok` means HTTP 200 **with** generated text. `200-empty` (HTTP 200 but no
     text, e.g. blocked or empty candidates) is a failure.
   - Errors show only the HTTP status (`http503`) or an exception class name;
     response bodies, reason text and keys are never printed.
   - The probe exits `1` if any call fails, or `2` for invalid configuration.
3. Interpret with care. 429 and 503 *suggest* quota limits or provider
   capacity pressure but do not prove the root cause; a single run is a
   snapshot. Fast sequential calls with slow or 503 concurrent calls at the
   same input size point toward capacity, not proof of it.
4. Pick fallbacks that stay `ok` with low `max_hdr` under the same load, and
   set them in `SPORTSCLAW_GOOGLE_FALLBACK_MODELS` (direct) or
   `SPORTSCLAW_GATEWAY_FALLBACK_MODELS` (gateway; verify separately, since the
   probe does not exercise the gateway).

Production impact: every probe call is a real, billed request against the same
project quota production uses. Wide runs (large `PROBE_REPEAT`, high
concurrency, several models) add load and spend and can themselves trigger
429s for live traffic, so run them sparingly and off-peak.

Fallback events are written to stderr as
`[sportsclaw] gemini fallback <from> -> <to> (<reason>)`.
