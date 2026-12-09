/**
 * Coalesces streamed answer text into `text_delta` progress events.
 *
 * Model providers send many tiny chunks. Downstream (relay, app backend,
 * phone) wants a steady, cheap update rate, so chunks are buffered and sent
 * at most once per interval (default 60 ms). A change of step, `flush()` and
 * `reset()` send what is buffered first, so order is always kept.
 */

import type { ToolProgressEvent } from "./types.js";

export const TEXT_DELTA_INTERVAL_MS = 60;

export interface TextDeltaEmitter {
  push(step: number, delta: string): void;
  /** Sends buffered text now. */
  flush(): void;
  /** Tells consumers to drop the draft so far (a retried or replaced model call). */
  reset(): void;
}

export function createTextDeltaEmitter(
  emit: (event: ToolProgressEvent) => void,
  intervalMs: number = TEXT_DELTA_INTERVAL_MS,
): TextDeltaEmitter {
  let step = 0;
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sentAny = false;

  const send = (event: ToolProgressEvent) => {
    try {
      emit(event);
    } catch {
      // observers never break the run
    }
  };
  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!buffer) return;
    const delta = buffer;
    buffer = "";
    sentAny = true;
    send({ type: "text_delta", step, delta });
  };

  return {
    push(nextStep, delta) {
      if (!delta) return;
      if (nextStep !== step) {
        flush();
        step = nextStep;
      }
      buffer += delta;
      if (timer === undefined) {
        timer = setTimeout(flush, intervalMs);
        (timer as { unref?: () => void }).unref?.();
      }
    },
    flush,
    reset() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      buffer = "";
      step = 0;
      if (sentAny) send({ type: "text_reset" });
      sentAny = false;
    },
  };
}
