// The start-up install check must not move a pinned sports-skills install.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sportsSkillsInstallTarget } from "../dist/schema.js";

describe("sports-skills install target", () => {
  it("adds the F1 extra at the installed version, without an upgrade", () => {
    assert.deepEqual(sportsSkillsInstallTarget("0.42.0"), { target: "sports-skills[f1]==0.42.0", flags: [] });
  });

  it("installs the latest release with the extra when nothing is installed", () => {
    assert.deepEqual(sportsSkillsInstallTarget(null), { target: "sports-skills[f1]", flags: ["--upgrade"] });
  });
});
