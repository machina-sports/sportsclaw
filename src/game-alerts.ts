/**
 * sportsclaw — Game Alert Service
 *
 * Receives semantic GameEvents, resolves subscribers, dedups, and routes:
 *   routine (game_start, score_change) → templated delivery (no LLM)
 *   headline (lead_change, final)      → engine.run() reasoning, with a
 *                                        templated fallback if the engine
 *                                        throws (e.g. daily budget exhausted)
 *
 * Collaborators are injected so the orchestration is unit-testable with fakes.
 * Production wiring lives in the Telegram listener (see plan Task 5).
 */

import type { GameEvent, GameState, GameSubscription, GameEventType } from "./types.js";
import type { AlertJudge } from "./alert-worthiness.js";
import { GameSubscriptionStore } from "./game-subscriptions.js";
import { relayManager } from "./relay.js";

const HEADLINE: ReadonlySet<GameEventType> = new Set(["lead_change", "final"]);
const DEDUP_TTL_MS = 30 * 60 * 1000; // 30 min

export interface DeliveryTarget {
  platform: GameSubscription["platform"];
  chatId: string;
}

export interface GameAlertServiceDeps {
  store: GameSubscriptionStore;
  /** Send a message to a target. Returns true on success. */
  deliver: (target: DeliveryTarget, text: string) => Promise<boolean>;
  /** Produce a fan-aware headline message via the engine. May throw (budget). */
  runEngine: (prompt: string, sub: GameSubscription) => Promise<string>;
  /** Clock injection for dedup TTL (default Date.now). */
  now?: () => number;
  /** When set, only deliver to subscribers on this platform (per-listener loops). */
  platform?: GameSubscription["platform"];
  /** Optional alert-worthiness judge for score events (see alert-worthiness.ts). */
  judge?: AlertJudge;
}

/**
 * Render a deterministic, zero-LLM alert line for an event, in the shape of a
 * sports-app push: a short headline read off the score (who leads and by how
 * much, who won), one emoji, then the score and status in parentheses.
 * Nothing beyond the event's own state.
 */
export function renderAlert(event: GameEvent, _sub: GameSubscription): string {
  const { state } = event;
  const box = (prefix = "") =>
    `(${prefix}${state.home} ${state.homeScore} - ${state.awayScore} ${state.away}${state.detail && event.type !== "final" ? `, ${state.detail}` : ""})`;
  const leader = state.leader === "home" ? state.home : state.leader === "away" ? state.away : null;
  const margin = Math.abs(state.homeScore - state.awayScore);
  switch (event.type) {
    case "game_start": return `Game On 🟢 ${box()}`;
    case "score_change": return `${leader ? `${leader} Up ${margin}` : "All Square"} 📣 ${box()}`;
    case "lead_change": return `${leader ?? state.home} Take the Lead 🔄 ${box()}`;
    case "final": return `${leader ? `${leader} Win` : "All Square at the End"} ✅ ${box("FINAL: ")}`;
    default: return box();
  }
}

/** Build the constrained engine prompt for a headline event. */
export function headlinePrompt(event: GameEvent, sub: GameSubscription): string {
  const { state } = event;
  return [
    `A game you are following just had a ${event.type.replace("_", " ")}.`,
    `Game: ${state.home} ${state.homeScore}–${state.awayScore} ${state.away} (${state.status}).`,
    ...(state.detail ? [`Status: ${state.detail}.`] : []),
    `The user follows ${sub.team}.`,
    `Write one short alert in the shape of a sports-app push notification:`,
    `a headline of 2 to 6 words with at most one emoji at its end, then one short line with the score as (${state.home} ${state.homeScore} - ${state.awayScore} ${state.away}).`,
    `Use only the facts above. Do not add stats, records, streaks, players or history that are not listed here.`,
    `Do not ask questions. Do not call tools. Just the message.`,
  ].join(" ");
}

export class GameAlertService {
  private deps: GameAlertServiceDeps;
  private now: () => number;
  private platform?: GameSubscription["platform"];
  private seen = new Map<string, number>(); // dedup key → timestamp

  constructor(deps: GameAlertServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.platform = deps.platform;
  }

  private dedupKey(event: GameEvent): string {
    return `${event.gameId}:${event.type}:${event.scoreSignature}`;
  }

  private firstSeen(event: GameEvent): boolean {
    const key = this.dedupKey(event);
    const ts = this.now();
    const prev = this.seen.get(key);
    if (prev !== undefined && ts - prev < DEDUP_TTL_MS) return false;
    this.seen.set(key, ts);
    if (this.seen.size > 5000) {
      for (const [k, t] of this.seen) if (ts - t >= DEDUP_TTL_MS) this.seen.delete(k);
    }
    return true;
  }

  /** Subscribers interested in either team of the event's game. */
  private async resolveSubscribers(state: GameState): Promise<GameSubscription[]> {
    const [home, away] = await Promise.all([
      this.deps.store.findSubscribers(state.sport, state.home),
      this.deps.store.findSubscribers(state.sport, state.away),
    ]);
    const byTarget = new Map<string, GameSubscription>();
    for (const s of [...home, ...away]) byTarget.set(`${s.platform}:${s.chatId}`, s);
    const resolved = [...byTarget.values()];
    return this.platform ? resolved.filter((s) => s.platform === this.platform) : resolved;
  }

  /** Process one semantic event: dedup, resolve, route, deliver. */
  async handleEvent(event: GameEvent): Promise<void> {
    if (!this.firstSeen(event)) return;
    const subs = await this.resolveSubscribers(event.state);
    if (subs.length === 0) return;

    // Kickoffs and finals always go out; score events may be judged first.
    if (this.deps.judge && (event.type === "score_change" || event.type === "lead_change")) {
      const judgement = await this.deps.judge(event);
      console.error(`[sportsclaw] alert_decision ${JSON.stringify({
        gameId: event.gameId, type: event.type, score: event.scoreSignature, detail: event.state.detail ?? null,
        mode: judgement.mode, level: judgement.level, deliver: judgement.deliver, reason: judgement.reason,
        subscribers: subs.length,
      })}`);
      if (!judgement.deliver) return;
    }

    for (const sub of subs) {
      let text: string;
      if (HEADLINE.has(event.type)) {
        try {
          text = (await this.deps.runEngine(headlinePrompt(event, sub), sub)).trim()
            || renderAlert(event, sub);
        } catch (err) {
          console.error(
            `[sportsclaw] alert engine fallback (${event.type}): ${err instanceof Error ? err.message : err}`
          );
          text = renderAlert(event, sub);
        }
      } else {
        text = renderAlert(event, sub);
      }

      try {
        await this.deps.deliver({ platform: sub.platform, chatId: sub.chatId }, text);
      } catch (err) {
        console.error(
          `[sportsclaw] alert delivery failed (${sub.platform}:${sub.chatId}): ${err instanceof Error ? err.message : err}`
        );
      }
    }
  }
}

/** Tool helper: validate + persist a subscription. Returns a user-facing string. */
export async function applyAlertSubscription(
  store: GameSubscriptionStore,
  params: {
    userId: string; platform: GameSubscription["platform"]; chatId: string;
    sport: string; team: string; now: string;
  }
): Promise<string> {
  const sport = params.sport?.trim().toLowerCase();
  const team = params.team?.trim();
  if (!sport || !team) return "Error: both sport and team are required.";
  if (!params.chatId) return "Error: no delivery target available for alerts on this platform.";
  await store.add({
    userId: params.userId, platform: params.platform, chatId: params.chatId,
    sport, team, createdAt: params.now,
  });
  return `Subscribed to ${team} (${sport}) alerts. I'll message you on goals, lead changes, and the final.`;
}

/** Tool helper: remove a subscription. Returns a user-facing string. */
export async function removeAlertSubscription(
  store: GameSubscriptionStore,
  params: { userId: string; platform: GameSubscription["platform"]; sport: string; team: string }
): Promise<string> {
  const sport = params.sport?.trim().toLowerCase();
  const team = params.team?.trim();
  if (!sport || !team) return "Error: both sport and team are required.";
  const removed = await store.remove(params.userId, params.platform, sport, team);
  return removed ? `Unsubscribed from ${team} (${sport}) alerts.` : `You weren't subscribed to ${team} (${sport}).`;
}

/** Best-effort publish of a GameEvent to the relay's game-events channel.
 * No-op unless SPORTSCLAW_RELAY_PUBLISH is set AND a relay is configured
 * (RELAY_API_KEY). Relay availability must never affect core alert delivery,
 * so this is opt-in and swallows all errors. */
export async function publishGameEvent(event: GameEvent): Promise<void> {
  if (process.env.SPORTSCLAW_RELAY_PUBLISH !== "1") return;
  try {
    await relayManager.publish("game-events", event);
  } catch {
    // relay broker unavailable / not configured — ignore.
  }
}
