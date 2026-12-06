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
   key and network. It fires `PROBE_PARALLEL` (default 4) ~48k-token calls per
   model in `PROBE_MODELS` and prints status and latency for each.
2. Fast sequential calls but slow or 503 parallel calls mean the model is
   short on capacity for your project, not a key, quota or network fault.
3. Pick fallbacks that stay at 200 with low max latency under the same load,
   and set them in `SPORTSCLAW_GOOGLE_FALLBACK_MODELS` (direct) or
   `SPORTSCLAW_GATEWAY_FALLBACK_MODELS` (gateway).

Fallback events are written to stderr as
`[sportsclaw] gemini fallback <from> -> <to> (<reason>)`.
