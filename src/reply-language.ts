/**
 * sportsclaw — Reply language for messages that do not show one.
 *
 * "Ok?", a player's name, "2-1", an emoji: the current message gives no
 * language, and the model then tends to follow its own replies or the tool
 * data (often English) instead of the user. For those messages only, one
 * decision call picks the language from the current message and the last few
 * USER messages, and the engine passes it as trusted caller configuration —
 * which the Language rules already put first.
 *
 * Opt-in, like the other decision features: SPORTSCLAW_REPLY_LANGUAGE_PROVIDER
 * =jev|gemini. Unset (or "off"), the prompt rules alone decide, as before.
 */

import { type ChoiceQuestion, type DecisionProvider, JevDecisionClient } from "./decision-client.js";
import { GeminiDecisionClient } from "./gemini-decision-client.js";
import { decide } from "./inference/decide.js";

export type ReplyLanguageProvider = "jev" | "gemini" | "off";

export const LANGUAGES: Record<string, string> = {
  en: "English", pt: "Portuguese", es: "Spanish", fr: "French", de: "German", it: "Italian", nl: "Dutch",
  tr: "Turkish", pl: "Polish", ar: "Arabic", hi: "Hindi", id: "Indonesian", ja: "Japanese", ko: "Korean",
  zh: "Chinese", ru: "Russian",
};
const UNCLEAR = "unclear";
const RECENT_USER_MESSAGES = 3;
/** Below this confidence the prompt rules decide, as before. */
export const MIN_CONFIDENCE = 0.6;

export function replyLanguageProvider(env: NodeJS.ProcessEnv = process.env): ReplyLanguageProvider {
  const chosen = (env.SPORTSCLAW_REPLY_LANGUAGE_PROVIDER ?? "").trim().toLowerCase();
  return chosen === "jev" || chosen === "gemini" ? chosen : "off";
}

/** A message that shows no language of its own: at most three words, or no letters at all. */
export function isAmbiguousMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!/\p{L}/u.test(trimmed)) return true;
  return trimmed.split(/\s+/).length <= 3;
}

export const LANGUAGE_QUESTION_INSTRUCTIONS =
  "The state holds a user's current message to a sports assistant and the user's own recent messages, oldest " +
  "first. Which language should the reply be in? If the current message clearly shows a language, pick it. If it " +
  "is too short or neutral to tell (a name, a score, 'ok?', an emoji), pick the language of the user's recent " +
  "messages. Pick 'unclear' when neither shows a language.";

export function languageDirective(code: string): string {
  return (
    `Reply language for this turn: ${LANGUAGES[code]}. The user's current message does not show a language, and ` +
    "their recent messages are in this one. Keep names and identifiers as they are."
  );
}

export interface ReplyLanguageOptions {
  provider: "jev" | "gemini";
  env?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  /** Test seam: a ready decision provider. */
  client?: Pick<DecisionProvider, "decide">;
}

/** The language code to reply in, or null to leave the choice to the prompt rules. */
export async function decideReplyLanguage(
  current: string,
  recentUserMessages: string[],
  options: ReplyLanguageOptions,
): Promise<string | null> {
  const recent = recentUserMessages.filter((m) => m.trim()).slice(-RECENT_USER_MESSAGES);
  if (!recent.length) return null;
  const criteria: Record<string, string> = Object.fromEntries(Object.entries(LANGUAGES));
  criteria[UNCLEAR] = "Neither the current message nor the recent messages show a language.";
  const question: ChoiceQuestion = { type: "choice", instructions: LANGUAGE_QUESTION_INSTRUCTIONS, criteria };
  const config = { dataPolicy: "cloud_allowed" as const, timeoutMs: 5_000, env: options.env };
  const client = options.client ?? (options.provider === "jev" ? new JevDecisionClient(config) : new GeminiDecisionClient(config));
  try {
    const result = await decide(
      { purpose: "routing" },
      client,
      {
        state: { current_message: current.slice(0, 500), recent_user_messages: recent.map((m) => m.slice(0, 500)) },
        questions: { language: question },
      },
      { abortSignal: options.abortSignal },
    );
    const answer = result.ok ? result.answers.language : undefined;
    if (answer?.type !== "choice" || answer.choice === UNCLEAR || !(answer.choice in LANGUAGES)) return null;
    return answer.confidence >= MIN_CONFIDENCE ? answer.choice : null;
  } catch {
    return null;
  }
}

/** Text of the user's earlier messages, from caller history or the engine's own transcript. */
export function recentUserTexts(
  history: Array<{ role: string; content: unknown }> | undefined,
  transcript: Array<{ role: string; content: unknown }>,
): string[] {
  const source = history && history.length ? history : transcript;
  const texts: string[] = [];
  for (const message of source) {
    if (message.role !== "user") continue;
    if (typeof message.content === "string") texts.push(message.content);
    else if (Array.isArray(message.content)) {
      const text = (message.content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join(" ");
      if (text) texts.push(text);
    }
  }
  // Memory and context blocks ride on user messages as bracketed injections; they are not the user writing.
  return texts.filter((t) => !t.trim().startsWith("[")).slice(-RECENT_USER_MESSAGES);
}
