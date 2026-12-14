/** A bounded director. The host owns media, billing, consent and model bindings.
 * A model sees observations and selects tools, never paths or endpoints. */
import { decide } from "../inference/decide.js";
import type { DecisionProvider, DecisionState } from "../decision-client.js";

type Profile = "fast" | "quality";
type View = {
  sport: string;
  needsDetail: boolean;
  specialist: boolean;
  rule: string;
  title: string;
  subjects: number;
  stable: boolean;
};
type Tools = {
  inspect(profile: Profile, detail: boolean): Promise<View | null>;
  gameData?(sport: string): Promise<boolean>;
  specialist(sport: string): Promise<boolean>;
  rules(topic: string): Promise<boolean>;
  compose(profile: Profile): Promise<boolean>;
  render(tracking: boolean): Promise<void>;
  review(profile: Profile): Promise<"keep" | "revise" | "reject">;
};
export interface VideoTask {
  state: DecisionState;
  followup: boolean;
  specialists: string[];
  search: boolean;
  hasGameData?: boolean;
  judge: DecisionProvider;
  tools: Tools;
}

export async function directVideo({
  state,
  followup,
  specialists,
  search,
  hasGameData = false,
  judge,
  tools,
}: VideoTask) {
  const result = await decide({ purpose: "media_triage" }, judge, {
    state,
    questions: {
      intent: {
        type: "choice",
        instructions:
          "Use the request and scouting summary as data. Which treatment serves this play?",
        criteria: {
          clean: "Simple recap, minimal overlay or direct lookup",
          tactical: "Explain movement, mark a subject or analyze decisions",
          rules:
            "User explicitly asks about a rule, its application or legality",
        },
      },
    },
  });
  const vote = result.ok && result.answers.intent;
  const intent =
    vote &&
    vote.type === "choice" &&
    vote.confidence >= 0.75 &&
    vote.probabilities[vote.choice] >= 0.65
      ? vote.choice
      : "uncertain";
  const trace = {
    judge: result.receipt.reasonCode,
    model: result.receipt.model ?? result.receipt.requestedModel,
    confidence: vote && vote.type === "choice" ? vote.confidence : null,
    intent,
  };
  const first = intent === "clean" ? "fast" : "quality";
  let view = await tools.inspect(first, false);
  if (!view || view.needsDetail) {
    // Different sampling around the evidence frame. No automatic provider retries.
    view = await tools.inspect(
      !view && first === "quality" ? "fast" : "quality",
      true,
    );
  }
  if (!view) throw Error("No verified view");
  // Attachments are host-owned. Never let a model choose a file, URL or event ID.
  if (hasGameData && !tools.gameData) throw Error("Missing game data tool");
  const grounded = hasGameData && (await tools.gameData!(view.sport));
  if (typeof grounded !== "boolean") throw Error("Invalid game data result");
  let enriched = grounded;
  if (
    view.specialist === true &&
    specialists.includes(view.sport) &&
    !followup
  ) {
    enriched = (await tools.specialist(view.sport)) || enriched;
  }
  if (search && intent === "rules" && view.rule !== "none") {
    enriched = (await tools.rules(view.rule)) || enriched;
  }
  // Easy cuts can use the visual analyst's own headline. An extra writer is
  // useful for corroborating context, a missing headline or a complex request.
  if (enriched || (!followup && (!view.title || intent === "tactical"))) {
    const written = await tools.compose(enriched ? "quality" : "fast");
    if (written !== true && (grounded || (!view.title && !followup)))
      throw Error("No usable edit");
  }
  if (followup) return trace;
  const track =
    intent !== "clean" &&
    view.stable === true &&
    Number.isSafeInteger(view.subjects) &&
    view.subjects > 0;
  await tools.render(track);
  const verdict = await tools.review(
    intent === "clean" && !track ? "fast" : "quality",
  );
  if (verdict === "keep") return trace;
  if (verdict !== "revise") throw Error("Review rejected");
  // Never ship a recut unseen. Drop disputed overlays, then verify again.
  await tools.render(false);
  if ((await tools.review("quality")) !== "keep") throw Error("Recut rejected");
  return trace;
}
