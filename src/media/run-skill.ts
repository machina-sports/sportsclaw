import { randomUUID } from "node:crypto";
import { loadSkillGuides } from "../skill-guides.js";
import { ArtifactStore } from "./artifacts.js";
import { approvedJobBundles } from "./bundle.js";
import { inspectSource, LocalJobRunner, rightsCleared } from "./jobs.js";
import type { MediaConfig } from "./types.js";

/** Host-side entry point for a single approved source job. Never accept config from model input. */
export async function runSourceSkill(
  config: MediaConfig,
  skill: string,
  kind: string,
  path: string,
  input: unknown,
) {
  const bundles = await approvedJobBundles(loadSkillGuides());
  const bundle = bundles.find((b) => b.skill === skill);
  const decl = bundle?.decls.find((d) => d.kind === kind && d.readsSource);
  if (!bundle || !decl)
    throw new Error("Source skill unavailable or unapproved");
  if (
    Object.values(decl.inputSchema.properties ?? {}).some(
      (p) => p && typeof p === "object" && "x-artifact-kind" in p,
    )
  )
    throw new Error("Artifact handoffs require media_job_start");
  const { sha256 } = await inspectSource(config.workspaceDir, path);
  const rights = config.clearances?.find(
    (c) => c.sourceSha256 === sha256 && rightsCleared(c),
  );
  const store = new ArtifactStore({
    workspaceDir: config.workspaceDir,
    runId: randomUUID(),
  });
  const runner = new LocalJobRunner({ store, config });
  const { skillDir, bundleSha256 } = bundle;
  let job = await runner.start({
    decl,
    skillDir,
    bundleSha256,
    input,
    source: { path, sha256, rights },
  });
  while (job.state === "running" || job.state === "queued") {
    job = await runner.status(job.jobId, { waitSec: 20 });
  }
  if (job.state !== "succeeded") throw new Error(job.error ?? job.state);
  return { bundleSha256, job };
}
