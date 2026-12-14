import test from "node:test";
import assert from "node:assert/strict";
import { directVideo } from "../dist/media/video-director.js";

function setup(intent) {
  const calls = [];
  const view = {
    title: "Play",
    sport: "example",
    specialist: true,
    subjects: 1,
    stable: true,
    rule: "example",
  };
  const tools = {
    async inspect(profile, detail) {
      calls.push([profile, detail]);
      return view;
    },
    async specialist() {
      calls.push("specialist");
      return true;
    },
    async rules() {
      calls.push("rules");
      return true;
    },
    async compose(profile) {
      calls.push(profile);
      return true;
    },
    async render(track) {
      calls.push(["render", track]);
    },
    async review(profile) {
      calls.push(["review", profile]);
      return "keep";
    },
  };
  const judge = {
    decide: async () => ({
      ok: !!intent,
      receipt: { reasonCode: intent ? "answered" : "timeout" },
      answers: {
        intent: {
          type: "choice",
          choice: intent,
          confidence: 0.98,
          probabilities: { [intent]: 0.99 },
        },
      },
    }),
  };
  return {
    task: {
      state: {},
      specialists: [],
      search: true,
      followup: false,
      judge,
      tools,
    },
    view,
    calls,
  };
}
test("recap avoids additional models, tracking and unconfigured skills", async () => {
  const { task, calls } = setup("clean");
  await directVideo(task);
  assert.deepEqual(calls, [
    ["fast", false],
    ["render", false],
    ["review", "fast"],
  ]);
});
test("rule follow-up uses search and leaves the edit alone", async () => {
  const { task, calls } = setup("rules");
  await directVideo({ ...task, followup: true, specialists: ["example"] });
  assert.deepEqual(calls, [["quality", false], "rules", "quality"]);
});
test("use the enabled specialist on request and avoid marks through occlusion", async () => {
  const { task, calls, view } = setup("tactical");
  view.stable = false;
  await directVideo({ ...task, specialists: ["example"] });
  assert.deepEqual(calls, [
    ["quality", false],
    "specialist",
    "quality",
    ["render", false],
    ["review", "quality"],
  ]);
});
test("a rejected second review cannot loop or publish", async () => {
  const { task, calls } = setup(null);
  task.tools.review = async () => "revise";
  await assert.rejects(directVideo(task), /Recut rejected/);
  assert.deepEqual(calls, [
    ["quality", false],
    ["render", true],
    ["render", false],
  ]);
});
test("unusable observations stop before rendering", async () => {
  const { task, calls } = setup("clean");
  task.tools.inspect = async (p, d) => {
    calls.push([p, d]);
    return null;
  };
  await assert.rejects(directVideo(task), /No verified view/);
  assert.deepEqual(calls, [
    ["fast", false],
    ["quality", true],
  ]);
});

test("the selected game is read after inspection and informs a follow-up without rendering", async () => {
  const { task, calls } = setup("clean");
  task.tools.gameData = async (sport) => {
    calls.push(["data", sport]);
    return true;
  };
  await directVideo({ ...task, hasGameData: true, followup: true });
  assert.deepEqual(calls, [["fast", false], ["data", "example"], "quality"]);
});
test("a failed grounded write must not substitute an ungrounded recap", async () => {
  const { task } = setup("clean");
  task.tools.gameData = async () => true;
  task.tools.compose = async () => false;
  await assert.rejects(
    directVideo({ ...task, hasGameData: true }),
    /No usable edit/,
  );
});

test("unconfirmed tracking and game data never count as verified evidence", async () => {
  const { task, calls, view } = setup("tactical");
  task.tools.gameData = async () => "false";
  await assert.rejects(
    directVideo({ ...task, hasGameData: true }),
    /game data/,
  );
  view.stable = "false";
  await directVideo(task);
  assert.deepEqual(
    calls.filter((c) => c[0] === "render"),
    [["render", false]],
  );
});
