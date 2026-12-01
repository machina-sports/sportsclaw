// The start-up install check must not move a pinned sports-skills install.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { ensureSportsSkills, sportsSkillsInstallTarget } from "../dist/schema.js";

describe("sports-skills install target", () => {
  it("adds the F1 extra at the installed version, without an upgrade", () => {
    assert.deepEqual(sportsSkillsInstallTarget("0.42.0"), { target: "sports-skills[f1]==0.42.0", flags: [] });
  });

  it("installs the latest release with the extra when nothing is installed", () => {
    assert.deepEqual(sportsSkillsInstallTarget(null), { target: "sports-skills[f1]", flags: ["--upgrade"] });
  });
});

it("probes sports-skills once when F1 is already installed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sportsclaw-preflight-"));
  try {
    const python = join(dir, "python3");
    writeFileSync(python, `#!/bin/sh
case "$2" in
  *sys.version_info*) printf '3.12.0\\n' ;;
  'import sports_skills') printf 'base\\n' >> "\${0%/*}/calls" ;;
  'from sports_skills import f1'*) printf 'f1\\n' >> "\${0%/*}/calls" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    assert.equal(await ensureSportsSkills({ pythonPath: python }), true);
    assert.equal(readFileSync(join(dir, "calls"), "utf8"), "f1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
