import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runSourceSkill,
  bundleSha256,
  hashFile,
  JOB_ALLOWLIST_ENV,
} from "../dist/media/index.js";

test("native source job requires discovery, approved bundle, workspace and matching clearance", async (t) => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "source-skill-"));
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("./fixtures/media/", import.meta.url));
  process.env.SPORTSCLAW_SKILL_GUIDES_DIR = root;
  const skill = "pack-jobs",
    kind = "source-job";
  const path = join(workspaceDir, "source.mp4");
  writeFileSync(path, "fixture");
  const config = { workspaceDir, rightsCheck: "require" };
  const run = (file = path) => runSourceSkill(config, skill, kind, file, {});
  delete process.env[JOB_ALLOWLIST_ENV];
  await assert.rejects(run(), /unapproved/);
  process.env[JOB_ALLOWLIST_ENV] = JSON.stringify([
    { skill, kind, bundleSha256: await bundleSha256(join(root, skill)) },
  ]);
  await assert.rejects(run(join(root, skill, "jobs.json")), {
    code: "source_outside",
  });
  await assert.rejects(run(), { code: "rights_required" });
  config.clearances = [
    {
      sourceSha256: await hashFile(path),
      rightsHolder: "fixture",
      licenseRef: "test",
      clearedForClipping: true,
    },
  ];
  config.clearances.unshift({
    ...config.clearances[0],
    clearedForClipping: false,
  });
  const { job } = await run();
  assert.equal(job.state, "succeeded");
  assert.equal(
    job.artifacts[0].sourceSha256,
    config.clearances[0].sourceSha256,
  );
  writeFileSync(path, "different");
  await assert.rejects(run(), { code: "rights_required" });
});
