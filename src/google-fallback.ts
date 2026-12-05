/**
 * Gemini overload fallback.
 *
 * When Google's capacity for a model is short, calls return 503 "high demand"
 * or stall for tens of seconds. The AI SDK retries the same model with backoff
 * and the main model call has no per-attempt bound, so one turn can wait out
 * the whole query timeout on a model that is not answering.
 *
 * This fetch wrapper bounds each attempt (to response headers) and, on a 503,
 * 429, 500 or a timed-out attempt, replays the same request against the next
 * model in a configured list by rewriting the `/models/<id>:` path segment.
 * The request body and response shape are the same across Gemini models, so
 * the AI SDK sees one ordinary response.
 *
 * Config (both optional; with neither set the wrapper is not installed):
 *   SPORTSCLAW_GOOGLE_FALLBACK_MODELS   comma-separated model ids, tried in order
 *   SPORTSCLAW_GOOGLE_ATTEMPT_TIMEOUT_MS per-attempt bound to response headers
 *                                        (default 45000 when fallbacks are set)
 */

const RETRYABLE_STATUS = new Set([429, 500, 503]);
const DEFAULT_ATTEMPT_TIMEOUT_MS = 45_000;
const MODEL_PATH = /\/models\/([^/:?]+)(:[A-Za-z]+)/;

export interface GoogleFallbackSettings {
  fallbackModels: string[];
  attemptTimeoutMs: number | undefined;
}

export interface GoogleFallbackEvent {
  from: string;
  to: string;
  reason: string;
}

/** Parse fallback settings from env. Returns undefined when nothing is configured. */
export function resolveGoogleFallbackSettings(
  env: Record<string, string | undefined> = process.env,
): GoogleFallbackSettings | undefined {
  const fallbackModels = (env.SPORTSCLAW_GOOGLE_FALLBACK_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9._-]+$/.test(s));
  const raw = env.SPORTSCLAW_GOOGLE_ATTEMPT_TIMEOUT_MS?.trim();
  const parsed = raw ? Number(raw) : NaN;
  const explicit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
  if (fallbackModels.length === 0 && explicit === undefined) return undefined;
  return {
    fallbackModels,
    attemptTimeoutMs: explicit ?? (fallbackModels.length > 0 ? DEFAULT_ATTEMPT_TIMEOUT_MS : undefined),
  };
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return (input as Request).url;
}

function attemptSignal(outer: AbortSignal | null | undefined, timeoutMs: number | undefined) {
  if (timeoutMs === undefined) return { signal: outer ?? undefined, timer: undefined, timedOut: () => false };
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    const reason = new Error(`Gemini attempt exceeded ${timeoutMs} ms`);
    reason.name = "TimeoutError";
    controller.abort(reason);
  }, timeoutMs);
  timer.unref?.();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  return { signal, timer, timedOut: () => fired };
}

/**
 * Wrap `base` so Gemini calls fall back to other models when the requested one
 * is overloaded. Non-model URLs (e.g. file uploads) pass through untouched.
 */
export function withGoogleFallback(
  settings: GoogleFallbackSettings,
  base: typeof fetch = fetch,
  onFallback: (e: GoogleFallbackEvent) => void = defaultLog,
): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    const m = MODEL_PATH.exec(url);
    if (!m) return base(input, init);
    const primary = m[1];
    const chain = [primary, ...settings.fallbackModels.filter((id) => id !== primary)];
    const outer = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let lastError: unknown;
    let lastResponse: Response | undefined;
    for (let i = 0; i < chain.length; i++) {
      const model = chain[i];
      const target = url.replace(MODEL_PATH, `/models/${model}$2`);
      const isLast = i === chain.length - 1;
      const { signal, timer, timedOut } = attemptSignal(outer, settings.attemptTimeoutMs);
      try {
        const res = await base(target, { ...init, ...(signal ? { signal } : {}) });
        if (timer) clearTimeout(timer);
        if (!RETRYABLE_STATUS.has(res.status) || isLast) return res;
        lastResponse = res;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        onFallback({ from: model, to: chain[i + 1], reason: `HTTP ${res.status}` });
      } catch (err) {
        if (timer) clearTimeout(timer);
        // Caller cancelled: never mask it with a fallback.
        if (outer?.aborted) throw err;
        if (!timedOut() || isLast) throw err;
        lastError = err;
        onFallback({ from: model, to: chain[i + 1], reason: "attempt timeout" });
      }
    }
    if (lastResponse) return lastResponse;
    throw lastError;
  };
}

function defaultLog(e: GoogleFallbackEvent): void {
  process.stderr.write(`[sportsclaw] gemini fallback ${e.from} -> ${e.to} (${e.reason})\n`);
}
