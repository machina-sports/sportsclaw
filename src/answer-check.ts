/**
 * sportsclaw — Did the answer actually answer? The decision step behind
 * web-search escalation (SPORTSCLAW_WEB_SEARCH=escalate).
 *
 * A first pass answers with the sports data tools only. This check reads the
 * question and that answer and decides whether it falls short; only then does
 * the engine run a second pass with web_search and web_fetch.
 *
 * The check is one yes/no, so it runs on a decision model: Jev or Gemini
 * Decisions (SPORTSCLAW_ANSWER_CHECK_PROVIDER, default: whichever has a key),
 * with the main model as the fallback ("model"). Any failure counts as
 * "complete": a broken check never adds a pass.
 */

import { type DecisionProvider, JevDecisionClient, type NoulQuestion } from "./decision-client.js";
import { GeminiDecisionClient } from "./gemini-decision-client.js";
import { decide } from "./inference/decide.js";
import type { InferenceReceipt } from "./inference/receipt.js";

export type AnswerCheckProvider = "jev" | "gemini" | "model";

/**
 * Below this probability of "complete", the answer is escalated. On 120
 * labelled answers (60 refusals, 60 committed answers), 0.4 caught all 60
 * refusals and escalated 1 committed answer; 0.5 escalated 3.
 */
export const COMPLETE_THRESHOLD = 0.4;

export function answerCheckProvider(env: NodeJS.ProcessEnv = process.env): AnswerCheckProvider {
  const chosen = (env.SPORTSCLAW_ANSWER_CHECK_PROVIDER ?? "").trim().toLowerCase();
  if (chosen === "jev" || chosen === "gemini" || chosen === "model") return chosen;
  if (env.TYPESAFE_API_KEY?.trim()) return "jev";
  // On AI Gateway the decision clients use the gateway key (see gatewayDecisionRoute).
  if (
    env.AI_GATEWAY_API_KEY?.trim() &&
    ((env.SPORTSCLAW_LLM_GATEWAY ?? "").trim().toLowerCase() === "vercel" ||
      (env.SPORTSCLAW_PROVIDER ?? "").trim().toLowerCase() === "gateway")
  ) {
    return "jev";
  }
  if ((env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY)?.trim()) return "gemini";
  return "model";
}

export const ANSWER_CHECK_QUESTION: NoulQuestion = {
  type: "noul",
  instructions:
    "The state holds a user's sports question and an assistant's answer. Is the answer complete — does it commit " +
    "to a specific answer to every part of the question? Judge completeness only, not whether the answer is right.",
  criteria: {
    true: "It commits to a specific name, number or verdict for every part of the question.",
    false:
      "It declines, says the data is unavailable, asks for a definition or more information instead of answering, " +
      "hedges between candidates without choosing, leaves out a name or number that was asked for, or rests on " +
      "figures it calls estimates or unverified.",
  },
};

export interface DecisionCheckOptions {
  provider: "jev" | "gemini";
  env?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  onReceipt?: (receipt: InferenceReceipt) => void;
  /** Test seam: a ready provider instead of the HTTP clients. */
  client?: Pick<DecisionProvider, "decide">;
}

/** The decision model's verdict, or null when it could not give one (the caller falls back). */
export async function decideAnswerCheck(
  question: string,
  answer: string,
  options: DecisionCheckOptions,
): Promise<(AnswerCheck & { probability: number }) | null> {
  const clipped = answer.length > 12_000 ? `${answer.slice(0, 6_000)}\n…\n${answer.slice(-6_000)}` : answer;
  const config = { dataPolicy: "cloud_allowed" as const, timeoutMs: 8_000, env: options.env };
  const client = options.client ?? (options.provider === "jev" ? new JevDecisionClient(config) : new GeminiDecisionClient(config));
  try {
    const result = await decide(
      { purpose: "verification", onReceipt: options.onReceipt },
      client,
      { state: { question: question.slice(0, 4_000), answer: clipped }, questions: { complete: ANSWER_CHECK_QUESTION } },
      { abortSignal: options.abortSignal },
    );
    const verdict = result.ok ? result.answers.complete : undefined;
    if (verdict?.type !== "noul") return null;
    return {
      complete: verdict.noul >= COMPLETE_THRESHOLD,
      reason: verdict.noul >= COMPLETE_THRESHOLD ? "" : "the answer does not commit to everything the question asks",
      probability: verdict.noul,
    };
  } catch {
    return null;
  }
}

export interface AnswerCheck {
  complete: boolean;
  reason: string;
}

export const ANSWER_CHECK_SYSTEM =
  "You check whether a sports assistant's answer actually answers the user's question. " +
  "Reply with JSON only: {\"complete\": true|false, \"reason\": \"<one short sentence>\"}. " +
  "complete is false when the answer declines or says the data is unavailable, asks the user for a definition " +
  "or more information instead of answering, hedges between candidates without committing to one, leaves out " +
  "a number or name the question asks for, or rests on figures it calls estimates or unverified. " +
  "complete is true when it commits to a specific answer to every part of the question, whether or not you " +
  "think that answer is right. Judge completeness only, not correctness.";

export function answerCheckPrompt(question: string, answer: string): string {
  const clipped = answer.length > 6000 ? `${answer.slice(0, 3000)}\n…\n${answer.slice(-3000)}` : answer;
  return `Question:\n${question}\n\nAnswer:\n${clipped}`;
}

export function parseAnswerCheck(text: string): AnswerCheck {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return { complete: true, reason: "check returned no verdict" };
  try {
    const data = JSON.parse(match[0]) as { complete?: unknown; reason?: unknown };
    if (typeof data.complete !== "boolean") return { complete: true, reason: "check returned no verdict" };
    return { complete: data.complete, reason: typeof data.reason === "string" ? data.reason.slice(0, 300) : "" };
  } catch {
    return { complete: true, reason: "check returned no verdict" };
  }
}

export function escalationNote(reason: string): string {
  return (
    "A first answer to this question, from the sports data tools alone, was judged incomplete" +
    (reason ? ` (${reason})` : "") +
    ". Use the data tools again where they help, and use web_search and web_fetch for what they cannot serve. " +
    "Cite every web-sourced figure with its link, and commit to an answer."
  );
}
