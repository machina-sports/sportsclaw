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
