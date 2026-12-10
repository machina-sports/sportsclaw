// A passing sports-skills preflight is remembered, so one-shot runs skip the
// Python imports before each answer until the TTL ends or packages change.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const home = mkdtempSync(join(tmpdir(), "sportsclaw-stamp-home-"));
process.env.HOME = home;
delete process.env.SPORTSCLAW_PREFLIGHT_TTL_SECONDS;
after(() => rmSync(home, { recursive: true, force: true }));

const { ensureSportsSkills, readPreflightStamp, clearPreflightStamp, preflightStampPath, getInstalledSportsSkillsVersionCached } =
  await import("../dist/schema.js");

/** A fake venv: <dir>/bin/python3 logging each probe, and <dir>/lib/python3.12/site-packages. */
function fakeVenv({ f1 = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sportsclaw-stamp-venv-"));
  mkdirSync(join(dir, "bin"));
  const site = join(dir, "lib", "python3.12", "site-packages");
  mkdirSync(site, { recursive: true });
  const python = join(dir, "bin", "python3");
  writeFileSync(python, `#!/bin/sh
echo "$2" | head -1 >> "${dir}/calls"
case "$2" in
  *sys.version_info*) printf '3.12.0\\n' ;;
  'from sports_skills import f1'*) ${f1 ? "exit 0" : "exit 1"} ;;
  'import importlib.metadata'*) printf '0.43.0\\n' ;;
  'import sports_skills') exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length : 0);
  return { dir, python, site, calls };
}

describe("preflight stamp", () => {
  it("probes Python once, then trusts the stamp", async () => {
    clearPreflightStamp();
    const v = fakeVenv();
    assert.equal(await ensureSportsSkills({ pythonPath: v.python }), true);
    const first = v.calls();
    assert.ok(first > 0);
    assert.ok(readPreflightStamp(v.python));
    assert.equal(await ensureSportsSkills({ pythonPath: v.python }), true);
    assert.equal(v.calls(), first, "second run spawns no Python");
    // The version is read once and kept on the stamp.
    assert.equal(getInstalledSportsSkillsVersionCached({ pythonPath: v.python }), "0.43.0");
    const withVersion = v.calls();
    assert.equal(getInstalledSportsSkillsVersionCached({ pythonPath: v.python }), "0.43.0");
    assert.equal(v.calls(), withVersion);
  });

  it("checks again for another interpreter, after a package change, or once the TTL ends", async () => {
    clearPreflightStamp();
    const v = fakeVenv();
    await ensureSportsSkills({ pythonPath: v.python });
    const other = fakeVenv();
    assert.equal(readPreflightStamp(other.python), null);

    // An install or removal touches site-packages.
    const later = new Date(Date.now() + 5_000);
    utimesSync(v.site, later, later);
    assert.equal(readPreflightStamp(v.python), null);

    await ensureSportsSkills({ pythonPath: v.python });
    assert.ok(readPreflightStamp(v.python));
    assert.equal(readPreflightStamp(v.python, Date.now() + 7 * 60 * 60 * 1000), null, "past the 6 h default");

    process.env.SPORTSCLAW_PREFLIGHT_TTL_SECONDS = "0";
    try {
      assert.equal(readPreflightStamp(v.python), null, "0 turns the stamp off");
    } finally {
      delete process.env.SPORTSCLAW_PREFLIGHT_TTL_SECONDS;
    }
  });

  it("a failed preflight leaves no stamp", async () => {
    clearPreflightStamp();
    const v = fakeVenv({ f1: false });
    // Repair is attempted with pip, which this fake interpreter refuses. PATH holds only
    // what the fake needs, so no real pip on this machine is ever run.
    const bin = join(v.dir, "path");
    mkdirSync(bin);
    symlinkSync("/usr/bin/head", join(bin, "head"));
    const path = process.env.PATH;
    process.env.PATH = bin;
    try {
      assert.equal(await ensureSportsSkills({ pythonPath: v.python }), false);
    } finally {
      process.env.PATH = path;
    }
    assert.equal(existsSync(preflightStampPath()), false);
  });
});
