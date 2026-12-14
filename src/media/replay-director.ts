/** A host provides source-bound tools. No model-supplied filenames, URLs, times or code. */
type Action = "detail" | "alternate" | "calibrate" | "render";
type Read = "first" | "detail" | "alternate";
type View = "broadcast" | "3D" | "Top" | "Side";
type Decision = { action: Action; view: View };
type Evidence = {
  sport: string;
  supported: number;
  atFocus: number;
  coverage: number;
  needsDetail: boolean;
  scene: boolean;
  canCalibrate: boolean;
  checked: boolean;
  preferred?: View;
};
export type ReplayTools = {
  scout(): Promise<void>;
  select(): Promise<void>;
  inspect(read: Read): Promise<boolean>;
  track(read: Read): Promise<void>;
  review(read: Read): Promise<Evidence>;
  angles(): Promise<boolean>;
  confirm(): Promise<boolean>;
  calibrate(read: Read): Promise<false | { needsDetail: boolean }>;
  decide(read: Read, options: Action[]): Promise<Decision | null>;
  render(
    read: Read,
    presentation: {
      view: View;
      alternate: boolean;
      checked: boolean;
      reason: string;
    },
  ): Promise<void>;
  remaining(): number;
};

function better(a: Evidence, b: Evidence) {
  // Compare evidence around the decision first, not the raw observation count.
  const rank = (v: Evidence) => [
    +!v.needsDetail,
    +!!v.atFocus,
    +v.scene,
    v.atFocus,
    v.coverage,
    v.supported,
  ];
  const other = rank(b);
  for (const [i, x] of rank(a).entries())
    if (x !== other[i]) return x > other[i];
  return false;
}

export async function directReplay(tools: ReplayTools) {
  const actions: string[] = [];
  const decisions: { read: Read; action: Action; by: "model" | "policy" }[] =
    [];
  async function call<T>(name: string, operation: () => Promise<T>) {
    actions.push(name);
    return operation();
  }
  await call("scout", tools.scout);
  await call("select", tools.select);
  async function assess(read: Read) {
    if ((await call(read, () => tools.inspect(read))) !== true) return null;
    await call("track", () => tools.track(read));
    const result = await call("review", () => tools.review(read));
    if (
      result.checked !== true ||
      typeof result.sport !== "string" ||
      !result.sport.trim() ||
      typeof result.scene !== "boolean" ||
      typeof result.canCalibrate !== "boolean" ||
      typeof result.needsDetail !== "boolean" ||
      !Number.isFinite(result.coverage) ||
      result.coverage < 0 ||
      result.coverage > 1 ||
      !Number.isSafeInteger(result.supported) ||
      !Number.isSafeInteger(result.atFocus) ||
      result.atFocus < 0 ||
      result.atFocus > result.supported
    )
      throw Error("Invalid replay review");
    return { read, result };
  }
  let best = await assess("first");
  let detailed = false;
  if (!best && tools.remaining() > 0) {
    detailed = true;
    best = await assess("detail");
  }
  if (!best) throw Error("No usable replay");
  let angleTried = false;
  const calibrated = new Set<Read>();
  let view: View = "broadcast";
  // Each action consumes a distinct capability. At most 2 extra reads, one
  // calibration per read, and one final presentation choice.
  for (let turn = 0; turn < 6; turn++) {
    const { read, result } = best;
    const options: Action[] = [];
    const left = tools.remaining();
    // On a supported scene the last request is better spent choosing a view.
    if (
      !detailed &&
      read !== "alternate" &&
      left > 0 &&
      (left > 1 || !result.scene || result.needsDetail)
    )
      options.push("detail");
    if (
      !result.scene &&
      result.canCalibrate &&
      !calibrated.has(read) &&
      left > 0
    )
      options.push("calibrate");
    if (
      !angleTried &&
      left >= 2 &&
      (result.needsDetail || !result.scene) &&
      (await call("angles", tools.angles)) === true
    )
      options.push("alternate");
    options.push("render");
    // Reserve inference for the chosen tool before asking the planner.
    const canAsk =
      left >= (options.includes("alternate") ? 3 : options.length > 1 ? 2 : 1);
    const choice = canAsk
      ? await call("decide", () => tools.decide(read, options))
      : null;
    const allowed = choice && options.includes(choice.action);
    const action = allowed
      ? choice.action
      : result.needsDetail && options.includes("detail")
        ? "detail"
        : options.includes("calibrate")
          ? "calibrate"
          : result.needsDetail && options.includes("alternate")
            ? "alternate"
            : !result.scene && options.includes("detail")
              ? "detail"
              : "render";
    decisions.push({ read, action, by: allowed ? "model" : "policy" });
    if (action === "render") {
      const requested = allowed ? choice.view : result.preferred;
      view = result.scene
        ? requested && ["broadcast", "Top", "Side", "3D"].includes(requested)
          ? requested
          : "3D"
        : "broadcast";
      break;
    }
    if (action === "calibrate") {
      calibrated.add(read);
      const fit = await call("calibrate", () => tools.calibrate(read));
      if (fit && typeof fit.needsDetail === "boolean") {
        result.scene = true;
        result.needsDetail ||= fit.needsDetail;
      }
      continue;
    }
    if (action === "alternate") {
      angleTried = true;
      if ((await call("confirm", tools.confirm)) !== true) continue;
    } else detailed = true;
    const next = await assess(action);
    if (
      next &&
      next.result.sport.toLowerCase() === result.sport.toLowerCase() &&
      better(next.result, result)
    )
      best = next;
  }
  const { read, result } = best;
  const reason =
    view === "broadcast"
      ? result.scene
        ? "The broadcast shows the action in context."
        : "The available frames support the broadcast view only."
      : view === "Top"
        ? "The overhead view shows estimated positions and spacing."
        : view === "Side"
          ? "The side view shows changes in height and position."
          : "The 3D view shows estimated movement from another angle.";
  const presentation = {
    view,
    reason,
    checked: result.checked,
    alternate: read === "alternate",
  };
  await call("render", () => tools.render(read, presentation));
  return { actions, decisions, read, presentation };
}
