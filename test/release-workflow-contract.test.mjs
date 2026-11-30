// The release workflow publishes a public package: nothing that publishes may
// run before verification or without the approval gate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");

/** The text of one top-level job, by its key. */
function job(name) {
  const jobs = workflow.split(/^jobs:\n/m)[1];
  const match = jobs.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:\\n|(?![\\s\\S]))`, "m"));
  assert.ok(match, `job ${name} must exist`);
  return match[1];
}

describe("release workflow", () => {
  it("starts from a version tag, or by hand for an existing tag", () => {
    assert.match(workflow, /on:\n  push:\n    tags:\n      - "v\*\.\*\.\*"/);
    assert.match(workflow, /workflow_dispatch:/);
    assert.doesNotMatch(workflow, /\n  pull_request/);
  });

  it("gives the workflow read-only access by default", () => {
    assert.match(workflow, /^permissions:\n  contents: read$/m);
  });

  it("verifies with no environment and no write access", () => {
    const verify = job("verify");
    assert.doesNotMatch(verify, /environment:/);
    assert.doesNotMatch(verify, /id-token|contents: write|secrets\./);
    assert.match(verify, /does not match package\.json/);
    assert.match(verify, /is not on main/);
    assert.match(verify, /package\.json repository\.url is/);
    assert.match(verify, /node --test test\/\*\.test\.mjs/);
  });

  it("publishes to npm only after verification and behind the release environment, with no stored token", () => {
    const publish = job("publish-npm");
    assert.match(publish, /needs: verify/);
    assert.match(publish, /environment: release/);
    assert.match(publish, /id-token: write/);
    assert.doesNotMatch(publish, /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./);
    assert.match(publish, /sha256sum --check --strict SHA256SUMS/);
    // A bare "release/<file>" is read by npm as a GitHub shorthand, and a registry-url writes a placeholder token.
    assert.match(publish, /npm publish \.\/release\/\*\.tgz/);
    assert.doesNotMatch(publish, /^\s*registry-url:/m);
  });

  it("runs the GitHub release and the image only after the approved publish job", () => {
    for (const name of ["github-release", "relay-image"]) {
      assert.match(job(name), /needs: \[verify, publish-npm\]/, name);
    }
    assert.match(job("github-release"), /contents: write/);
    assert.doesNotMatch(job("relay-image"), /contents: write|id-token/);
  });

  it("never puts the tag input straight into a shell command", () => {
    const runs = [...workflow.matchAll(/run: \|?\n?((?:\s{10,}.*\n?)+|.*)/g)].map((m) => m[0]);
    for (const run of runs) assert.doesNotMatch(run, /\$\{\{\s*(inputs\.tag|github\.ref_name|env\.TAG)\s*\}\}/, run.slice(0, 80));
  });
});
