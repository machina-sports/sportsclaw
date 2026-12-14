import assert from "node:assert/strict";
import { test } from "node:test";
import { directReplay } from "../dist/media/replay-director.js";

function evidence(changes = {}) {
  return {
    sport: "soccer",
    supported: 4,
    atFocus: 2,
    coverage: 0.8,
    checked: true,
    needsDetail: false,
    scene: false,
    canCalibrate: false,
    ...changes,
  };
}

function tools(changes = {}) {
  return {
    scout: async () => {},
    select: async () => {},
    inspect: async () => true,
    track: async () => {},
    review: async () => evidence(),
    remaining: () => 6,
    angles: async () => false,
    confirm: async () => assert.fail("Unexpected angle confirmation"),
    calibrate: async () => assert.fail("Unexpected calibration"),
    decide: async () => ({ action: "render", view: "Top" }),
    render: async () => {},
    ...changes,
  };
}

test("the model can choose an offered tool and then a calibrated view", async () => {
  let rendered;
  const result = await directReplay(
    tools({
      review: async () => evidence({ canCalibrate: true }),
      calibrate: async (read) => {
        assert.equal(read, "first");
        return { needsDetail: false };
      },
      decide: async (read, options) => {
        assert.equal(read, "first");
        if (options.includes("calibrate"))
          return { action: "calibrate", view: "broadcast" };
        assert.deepEqual(options, ["detail", "render"]);
        return { action: "render", view: "Side" };
      },
      render: async (read, presentation) => {
        rendered = { read, presentation };
      },
    }),
  );
  assert.deepEqual(result.decisions, [
    { read: "first", action: "calibrate", by: "model" },
    { read: "first", action: "render", by: "model" },
  ]);
  assert.equal(result.presentation.view, "Side");
  assert.deepEqual(rendered, {
    read: "first",
    presentation: result.presentation,
  });
});

test("an unoffered model action cannot authorize an alternate or its requested view", async () => {
  const result = await directReplay(
    tools({
      review: async () => evidence({ scene: true, preferred: "Top" }),
      decide: async (_, options) => {
        assert.ok(!options.includes("alternate"));
        return { action: "alternate", view: "Side" };
      },
    }),
  );
  assert.deepEqual(result.decisions, [
    { read: "first", action: "render", by: "policy" },
  ]);
  assert.equal(result.presentation.view, "Top");
  assert.equal(result.presentation.alternate, false);
});

test("a spent budget renders the checked broadcast without further inference", async () => {
  const result = await directReplay(
    tools({
      remaining: () => 0,
      review: async () =>
        evidence({ needsDetail: true, canCalibrate: true, preferred: "3D" }),
      decide: async () => assert.fail("No budget for a planner"),
    }),
  );
  assert.deepEqual(result.actions, [
    "scout",
    "select",
    "first",
    "track",
    "review",
    "render",
  ]);
  assert.equal(result.presentation.view, "broadcast");
  assert.equal(result.decisions[0].by, "policy");
});

test("reserve the final inference for detail and compare its review at the decision", async () => {
  let left = 1;
  const result = await directReplay(
    tools({
      remaining: () => left,
      inspect: async (read) => {
        if (read === "detail") left--;
        return true;
      },
      review: async (read) =>
        read === "first"
          ? evidence({ needsDetail: true, supported: 8, atFocus: 0 })
          : evidence({ supported: 2, atFocus: 1 }),
      decide: async () => assert.fail("No spare inference"),
    }),
  );
  assert.equal(left, 0);
  assert.equal(result.read, "detail");
  assert.deepEqual(
    result.decisions.map((d) => d.action),
    ["detail", "render"],
  );
});

test("alternate reads require confirmation, a matching sport and a stronger fresh review", async () => {
  for (const [confirmed, alternate, expected] of [
    [false, null, "first"],
    ["false", null, "first"],
    [true, evidence({ sport: "tennis", scene: true }), "first"],
    [true, evidence({ supported: 9, atFocus: 0 }), "first"],
    [true, evidence({ sport: "Soccer", scene: true }), "alternate"],
  ]) {
    const calls = [];
    const result = await directReplay(
      tools({
        angles: async () => true,
        confirm: async () => {
          calls.push("confirm");
          return confirmed;
        },
        inspect: async (read) => {
          calls.push(read);
          return true;
        },
        track: async (read) => calls.push("track " + read),
        review: async (read) => {
          calls.push("review " + read);
          return read === "alternate" ? alternate : evidence();
        },
        decide: async (_, options) => ({
          action: options.includes("alternate") ? "alternate" : "render",
          view: "3D",
        }),
      }),
    );
    assert.deepEqual(calls, [
      "first",
      "track first",
      "review first",
      "confirm",
      ...(confirmed === true
        ? ["alternate", "track alternate", "review alternate"]
        : []),
    ]);
    assert.equal(result.read, expected);
    assert.equal(result.presentation.alternate, expected === "alternate");
    assert.equal(
      result.presentation.view,
      expected === "alternate" ? "3D" : "broadcast",
    );
  }
});

test("unsupported scene views never override a broadcast-only review", async () => {
  for (const view of ["Top", "Side", "3D", "unknown"]) {
    const result = await directReplay(
      tools({ decide: async () => ({ action: "render", view }) }),
    );
    assert.equal(result.presentation.view, "broadcast");
  }
});

test("truthy strings cannot authorize a read, angle or spatial view", async () => {
  await assert.rejects(
    directReplay(tools({ inspect: async () => "false" })),
    /No usable replay/,
  );
  const result = await directReplay(
    tools({
      review: async () => evidence({ canCalibrate: true }),
      angles: async () => "false",
      calibrate: async () => "false",
      decide: async (_, options) => {
        assert.ok(!options.includes("alternate"));
        return {
          action: options.includes("calibrate") ? "calibrate" : "render",
          view: "3D",
        };
      },
    }),
  );
  assert.equal(result.presentation.view, "broadcast");
});

test("unchecked or inconsistent evidence cannot reach rendering", async () => {
  for (const invalid of [
    { checked: false },
    { coverage: NaN },
    { coverage: -1 },
    { coverage: 1.01 },
    { checked: "false" },
    { scene: "false" },
    { canCalibrate: 1 },
    { needsDetail: null },
    { sport: 42 },
    { sport: " " },
    { supported: 2.5 },
    { atFocus: 1.2 },
    { atFocus: -1 },
    { atFocus: 5 },
  ]) {
    await assert.rejects(
      directReplay(
        tools({
          review: async () => evidence(invalid),
          render: async () => assert.fail("Invalid evidence reached rendering"),
        }),
      ),
      /Invalid replay review/,
    );
  }
  await assert.rejects(
    directReplay(tools({ inspect: async () => false })),
    /No usable replay/,
  );
});

test("a weak camera fit triggers a new observation, a clean fit keeps the first", async () => {
  for (const weak of [true, false]) {
    const trace = await directReplay(
      tools({
        review: async (read) =>
          evidence({
            canCalibrate: read === "first",
            scene: read === "detail",
            coverage: read === "first" ? 0.96 : 0.88,
          }),
        decide: async () => null,
        calibrate: async () => ({ needsDetail: weak }),
      }),
    );
    assert.equal(trace.read, weak ? "detail" : "first");
    assert.equal(trace.presentation.view, "3D");
    assert.equal(trace.actions.includes("detail"), weak);
  }
});

test("one remaining request can select a view when the checked scene needs no more detail", async () => {
  const result = await directReplay(
    tools({
      remaining: () => 1,
      review: async () => evidence({ scene: true }),
      decide: async (_, options) => {
        assert.deepEqual(options, ["render"]);
        return { action: "render", view: "Side" };
      },
    }),
  );
  assert.equal(result.presentation.view, "Side");
  assert.equal(result.decisions[0].by, "model");
});

test("non-ball replays do not imply a ball or measured flight", async () => {
  for (const view of ["Top", "Side", "3D"]) {
    const result = await directReplay(
      tools({
        review: async () => evidence({ sport: "athletics", scene: true }),
        decide: async () => ({ action: "render", view }),
      }),
    );
    assert.equal(result.presentation.view, view);
    assert.doesNotMatch(result.presentation.reason, /ball|flight/i);
  }
});
