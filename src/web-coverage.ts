/**
 * sportsclaw — Do this turn's sports data tools cover the question?
 *
 * The web tools are refused until a data tool has been tried in the turn,
 * except when this decision says no offered data tool carries what the
 * question needs (award voting, an outside rating, a figure no tool serves).
 * One yes/no on a decision model (Jev or Gemini Decisions, same choice as the
 * answer check), made only when the model reaches for the web before any data
 * tool, once per turn. No decision model, or no answer: null, and
 * the data-tools-first rule applies.
 */

import { answerCheckProvider } from "./answer-check.js";
import { type DecisionProvider, JevDecisionClient, type NoulQuestion } from "./decision-client.js";
import { GeminiDecisionClient } from "./gemini-decision-client.js";
import { decide } from "./inference/decide.js";

/** At or above this probability the data tools are taken to cover the question. */
export const COVERED_THRESHOLD = 0.5;
const CATALOG_CHARS = 24_000;

export const COVERAGE_QUESTION: NoulQuestion = {
  type: "noul",
  instructions:
    "The state holds a user's sports question and the data tools an assistant can call, one per line as " +
    "'name: description'. Can these tools provide what the question needs — the right league, season, players or " +
    "teams, and the specific statistic, result or fact asked for?",
  criteria: {
    true: "A listed tool serves that data, directly or as figures the assistant can compute the answer from.",
    false:
      "The question needs something no listed tool carries: award or poll voting, a rating or grade published by " +
      "a named outside source, a metric no tool reports, news or context outside the tools, or a league or season " +
      "the tools do not cover.",
  },
};

export interface CoverageOptions {
  env?: NodeJS.ProcessEnv;
  abortSignal?: AbortSignal;
  /** Test seam: a ready decision provider. */
  client?: Pick<DecisionProvider, "decide">;
}

/** One line per tool, the description's first sentence, within the decision model's state limit. */
export function toolCatalog(tools: Array<{ name: string; description?: string }>): string {
  const lines: string[] = [];
  let size = 0;
  for (const t of tools) {
    const first = (t.description ?? "").split(/(?<=\.)\s/)[0].slice(0, 200);
    const line = `${t.name}: ${first}`;
    if (size + line.length + 1 > CATALOG_CHARS) break;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

/** true: the data tools cover it; false: they do not; null: no decision (data tools first applies). */
export async function decideCoverage(
  question: string,
  tools: Array<{ name: string; description?: string }>,
  options: CoverageOptions = {},
): Promise<boolean | null> {
  if (!tools.length) return false;
  const env = options.env ?? process.env;
  const provider = options.client ? "gemini" : answerCheckProvider(env);
  if (provider === "model") return null;
  const config = { dataPolicy: "cloud_allowed" as const, timeoutMs: 5_000, env };
  const client = options.client ?? (provider === "jev" ? new JevDecisionClient(config) : new GeminiDecisionClient(config));
  try {
    const result = await decide(
      { purpose: "routing" },
      client,
      { state: { question: question.slice(0, 4_000), data_tools: toolCatalog(tools) }, questions: { covered: COVERAGE_QUESTION } },
      { abortSignal: options.abortSignal },
    );
    const answer = result.ok ? result.answers.covered : undefined;
    if (answer?.type !== "noul") return null;
    return answer.noul >= COVERED_THRESHOLD;
  } catch {
    return null;
  }
}

export const DATA_TOOLS_FIRST_MESSAGE =
  "Not searched: call the sports data tools offered this turn first. Use the web only " +
  "for what they cannot serve, after you have called them.";

export const CITATION_RULE = "Give each figure you take from the web with its source link in your answer.";
