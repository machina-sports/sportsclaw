/**
 * Schema catalog categorization + `sportsclaw list` reporting — test suite
 *
 * The catalog is a mix of sports and support modules, each of which may be a
 * default (installed by `init --all`) or an optional extra. `sportsclaw list`
 * has to report those categories honestly instead of calling everything a
 * "sport schema", and the tool count has to come from the schemas on disk —
 * never from a hard-coded number.
 */

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  DEFAULT_SKILLS,
  DEFAULT_SPORT_SKILLS,
  OPTIONAL_SPORT_SKILLS,
  DEFAULT_SUPPORT_SKILLS,
  OPTIONAL_SUPPORT_SKILLS,
  bootstrapDefaultSchemas,
  categorizeSchema,
  loadAllSchemas,
  summarizeInstalledSchemas,
} from "../dist/schema.js";

// The verified catalog, spelled out here on purpose: if src/schema.ts drifts,
// these literals are what fail.
const EXPECTED_DEFAULT_SPORTS = [
  "football",
  "nfl",
  "nba",
  "nhl",
  "mlb",
  "wnba",
  "tennis",
  "cfb",
  "cbb",
  "golf",
  "f1",
  "cricket",
  "volleyball",
  "xctf",
  "mma",
];
const EXPECTED_OPTIONAL_SPORTS = ["esports"];
const EXPECTED_DEFAULT_SUPPORT = [
  "kalshi",
  "polymarket",
  "news",
  "metadata",
  "betting",
  "markets",
];
const EXPECTED_OPTIONAL_SUPPORT = ["polymarket-trading"];

const ALL_KNOWN = [
  ...EXPECTED_DEFAULT_SPORTS,
  ...EXPECTED_OPTIONAL_SPORTS,
  ...EXPECTED_DEFAULT_SUPPORT,
  ...EXPECTED_OPTIONAL_SUPPORT,
];

/** Build a schema object with `n` tools so tool totals are checkable. */
function fixtureSchema(sport, toolCount) {
  return {
    sport,
    version: "1.0.0",
    tools: Array.from({ length: toolCount }, (_, i) => ({
      name: `${sport}_tool_${i}`,
      command: `cmd_${i}`,
      description: "fixture tool",
      parameters: {},
    })),
  };
}

function createFakeSportsSkills(root, catalogModules, failingSkills = []) {
  const executable = join(root, "fake-sports-skills");
  const catalog = catalogModules === null
    ? null
    : { version: "offline-test", modules: catalogModules };
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "-m" || args[1] !== "sports_skills") process.exit(2);
if (args[2] === "catalog") {
  const catalog = ${JSON.stringify(catalog)};
  if (catalog === null) process.exit(1);
  process.stdout.write(JSON.stringify(catalog));
  process.exit(0);
}
if (args[3] === "schema") {
  const failing = ${JSON.stringify(failingSkills)};
  if (failing.includes(args[2])) {
    process.stderr.write("simulated schema outage for " + args[2]);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ sport: args[2], version: "offline-test", tools: [] }));
  process.exit(0);
}
process.exit(2);
`,
    "utf-8",
  );
  chmodSync(executable, 0o755);
  return executable;
}

async function runOfflineBootstrap(catalogModules) {
  const root = mkdtempSync(join(tmpdir(), "sportsclaw-bootstrap-"));
  const schemaDir = join(root, "schemas");
  const pythonPath = createFakeSportsSkills(root, catalogModules);
  const envKeys = ["sportsclaw_SCHEMA_DIR", "SPORTSCLAW_SKILLS", "sportsclaw_SKILLS"];
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const progress = [];

  process.env.sportsclaw_SCHEMA_DIR = schemaDir;
  delete process.env.SPORTSCLAW_SKILLS;
  delete process.env.sportsclaw_SKILLS;

  try {
    const count = await bootstrapDefaultSchemas(
      { pythonPath },
      { onProgress: (skill, ok) => progress.push([skill, ok]) },
    );
    const installed = readdirSync(schemaDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5));
    return { count, installed, progress };
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

describe("catalog constants", () => {
  it("exposes exactly the 15 default sports, in order", () => {
    assert.deepEqual([...DEFAULT_SPORT_SKILLS], EXPECTED_DEFAULT_SPORTS);
    assert.equal(DEFAULT_SPORT_SKILLS.length, 15);
  });

  it("exposes esports as the only optional sport", () => {
    assert.deepEqual([...OPTIONAL_SPORT_SKILLS], EXPECTED_OPTIONAL_SPORTS);
  });

  it("exposes exactly the 6 default support modules, in order", () => {
    assert.deepEqual([...DEFAULT_SUPPORT_SKILLS], EXPECTED_DEFAULT_SUPPORT);
    assert.equal(DEFAULT_SUPPORT_SKILLS.length, 6);
  });

  it("exposes polymarket-trading as the only optional support module", () => {
    assert.deepEqual([...OPTIONAL_SUPPORT_SKILLS], EXPECTED_OPTIONAL_SUPPORT);
  });

  it("keeps the four categories disjoint", () => {
    const seen = new Set();
    for (const name of ALL_KNOWN) {
      assert.ok(!seen.has(name), `${name} appears in more than one category`);
      seen.add(name);
    }
    assert.equal(seen.size, 23);
  });

  it("keeps DEFAULT_SKILLS backwards compatible: default sports then default support", () => {
    assert.deepEqual(
      [...DEFAULT_SKILLS],
      [...EXPECTED_DEFAULT_SPORTS, ...EXPECTED_DEFAULT_SUPPORT]
    );
    assert.equal(DEFAULT_SKILLS.length, 21);
  });
});

describe("bootstrapDefaultSchemas", () => {
  it("installs only defaults when offline discovery includes optional and unknown extras", async () => {
    const extras = ["esports", "polymarket-trading", "quidditch"];
    const result = await runOfflineBootstrap([
      extras[0],
      ...[...DEFAULT_SKILLS].reverse(),
      ...extras.slice(1),
    ]);

    assert.equal(result.count, DEFAULT_SKILLS.length);
    assert.deepEqual(result.installed.sort(), [...DEFAULT_SKILLS].sort());
    assert.deepEqual(
      result.progress.map(([skill]) => skill).sort(),
      [...DEFAULT_SKILLS].sort(),
    );
    assert.ok(result.progress.every(([, ok]) => ok));
    assert.ok(extras.every((extra) => !result.installed.includes(extra)));
  });

  it("falls back to every default when offline catalog discovery is unavailable", async () => {
    const result = await runOfflineBootstrap(null);

    assert.equal(result.count, DEFAULT_SKILLS.length);
    assert.deepEqual(result.installed.sort(), [...DEFAULT_SKILLS].sort());
    assert.deepEqual(
      result.progress.map(([skill]) => skill).sort(),
      [...DEFAULT_SKILLS].sort(),
    );
    assert.ok(result.progress.every(([, ok]) => ok));
  });
});

// ---------------------------------------------------------------------------
// Fail-closed bootstrap completeness
//
// docker/relay/Dockerfile runs `RUN node dist/index.js init --all --verbose`
// unguarded, so `init --all` is the only thing standing between a partial
// bootstrap and a green image with a partial/empty schema catalog.
// ---------------------------------------------------------------------------

describe("assertDefaultBootstrapComplete", () => {
  let assertDefaultBootstrapComplete;

  before(async () => {
    ({ assertDefaultBootstrapComplete } = await import("../dist/schema.js"));
  });

  it("accepts a complete bootstrap", () => {
    assert.doesNotThrow(() =>
      assertDefaultBootstrapComplete(DEFAULT_SKILLS.length)
    );
    assert.doesNotThrow(() => assertDefaultBootstrapComplete(3, 3));
  });

  it("rejects a partial bootstrap and reports actual vs expected counts", () => {
    assert.throws(
      () => assertDefaultBootstrapComplete(DEFAULT_SKILLS.length - 1),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, new RegExp(String(DEFAULT_SKILLS.length - 1)));
        assert.match(err.message, new RegExp(String(DEFAULT_SKILLS.length)));
        return true;
      }
    );
  });

  it("rejects a zero-schema bootstrap", () => {
    assert.throws(() => assertDefaultBootstrapComplete(0));
  });

  it("rejects counts that are not whole non-negative numbers", () => {
    for (const bogus of [Number.NaN, -1, 19.5, Infinity, "20", null, undefined]) {
      assert.throws(
        () => assertDefaultBootstrapComplete(bogus, DEFAULT_SKILLS.length),
        `expected ${String(bogus)} to be rejected`
      );
    }
  });

  it("rejects an over-count instead of treating it as complete", () => {
    assert.throws(() =>
      assertDefaultBootstrapComplete(DEFAULT_SKILLS.length + 1)
    );
  });
});

describe("sportsclaw init --all (CLI, fail-closed)", () => {
  function runInitAll(failingSkills) {
    const root = mkdtempSync(join(tmpdir(), "sportsclaw-init-all-"));
    const schemaDir = join(root, "schemas");
    const home = join(root, "home");
    mkdirSync(schemaDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const pythonPath = createFakeSportsSkills(
      root,
      [...DEFAULT_SKILLS],
      failingSkills
    );

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PYTHON_PATH: pythonPath,
      sportsclaw_SCHEMA_DIR: schemaDir,
    };
    delete env.SPORTSCLAW_SKILLS;
    delete env.sportsclaw_SKILLS;

    try {
      const result = spawnSync(
        "node",
        ["dist/index.js", "init", "--all", "--verbose"],
        { encoding: "utf-8", env }
      );
      const installed = readdirSync(schemaDir).filter((n) => n.endsWith(".json"));
      return {
        status: result.status,
        output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
        installed,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("exits nonzero when some default schemas cannot be installed", () => {
    const failing = ["nba", "kalshi"];
    const expected = DEFAULT_SKILLS.length;
    const run = runInitAll(failing);

    assert.equal(run.installed.length, expected - failing.length);
    assert.notEqual(
      run.status,
      0,
      `a partial bootstrap must not exit 0; output:\n${run.output}`
    );
    assert.match(run.output, new RegExp(String(expected - failing.length)));
    assert.match(run.output, new RegExp(String(expected)));
    // The repair hint stays, so the operator still knows what to do.
    assert.match(run.output, /sports-skills/);
  });

  it("exits zero when every default schema installs", () => {
    const run = runInitAll([]);

    assert.equal(run.installed.length, DEFAULT_SKILLS.length);
    assert.equal(run.status, 0, `expected exit 0; output:\n${run.output}`);
  });
});

describe("categorizeSchema", () => {
  it("classifies every known schema", () => {
    for (const name of EXPECTED_DEFAULT_SPORTS) {
      assert.equal(categorizeSchema(name), "default-sport", name);
    }
    for (const name of EXPECTED_OPTIONAL_SPORTS) {
      assert.equal(categorizeSchema(name), "optional-sport", name);
    }
    for (const name of EXPECTED_DEFAULT_SUPPORT) {
      assert.equal(categorizeSchema(name), "default-support", name);
    }
    for (const name of EXPECTED_OPTIONAL_SUPPORT) {
      assert.equal(categorizeSchema(name), "optional-support", name);
    }
  });

  it("classifies anything else as unknown", () => {
    assert.equal(categorizeSchema("quidditch"), "unknown");
    assert.equal(categorizeSchema(""), "unknown");
  });
});

describe("summarizeInstalledSchemas", () => {
  it("reports 16 sports, 7 support modules, 23 schemas and the summed tool count for a full install", () => {
    // Distinct per-schema counts so a wrong sum cannot pass by accident.
    const schemas = ALL_KNOWN.map((name, i) => fixtureSchema(name, i + 1));
    const expectedTools = schemas.reduce((sum, s) => sum + s.tools.length, 0);

    const summary = summarizeInstalledSchemas(schemas);

    assert.deepEqual(summary.defaultSports, EXPECTED_DEFAULT_SPORTS);
    assert.deepEqual(summary.optionalSports, EXPECTED_OPTIONAL_SPORTS);
    assert.deepEqual(summary.defaultSupport, EXPECTED_DEFAULT_SUPPORT);
    assert.deepEqual(summary.optionalSupport, EXPECTED_OPTIONAL_SUPPORT);
    assert.deepEqual(summary.unknown, []);
    assert.equal(summary.totalSports, 16);
    assert.equal(summary.totalSupport, 7);
    assert.equal(summary.totalSchemas, 23);
    assert.equal(summary.totalTools, expectedTools);
  });

  it("preserves unrecognized schemas as unknown without counting them as sports", () => {
    const summary = summarizeInstalledSchemas([
      fixtureSchema("nba", 3),
      fixtureSchema("quidditch", 2),
    ]);

    assert.deepEqual(summary.defaultSports, ["nba"]);
    assert.deepEqual(summary.unknown, ["quidditch"]);
    assert.equal(summary.totalSports, 1);
    assert.equal(summary.totalSupport, 0);
    assert.equal(summary.totalSchemas, 2);
    assert.equal(summary.totalTools, 5);
  });

  it("returns empty categories and zero totals for an empty install", () => {
    const summary = summarizeInstalledSchemas([]);
    assert.deepEqual(summary.defaultSports, []);
    assert.deepEqual(summary.optionalSports, []);
    assert.deepEqual(summary.defaultSupport, []);
    assert.deepEqual(summary.optionalSupport, []);
    assert.deepEqual(summary.unknown, []);
    assert.equal(summary.totalSports, 0);
    assert.equal(summary.totalSupport, 0);
    assert.equal(summary.totalSchemas, 0);
    assert.equal(summary.totalTools, 0);
  });

  it("tolerates a schema with no tools array", () => {
    const summary = summarizeInstalledSchemas([{ sport: "nba" }]);
    assert.equal(summary.totalSchemas, 1);
    assert.equal(summary.totalTools, 0);
  });
});

// ---------------------------------------------------------------------------
// CLI: `sportsclaw list` / `sportsclaw list --json`
// ---------------------------------------------------------------------------

describe("sportsclaw list (CLI)", () => {
  let schemaDir;
  let emptyDir;

  const INSTALLED = [
    ["nba", 4],
    ["nfl", 3],
    ["esports", 2],
    ["kalshi", 5],
    ["polymarket-trading", 1],
    ["quidditch", 6],
  ];
  const EXPECTED_TOOLS = INSTALLED.reduce((sum, [, n]) => sum + n, 0);

  function runList(args, dir, extraEnv = {}) {
    const env = { ...process.env, sportsclaw_SCHEMA_DIR: dir, ...extraEnv };
    if (!("SPORTSCLAW_SKILLS" in extraEnv)) delete env.SPORTSCLAW_SKILLS;
    if (!("sportsclaw_SKILLS" in extraEnv)) delete env.sportsclaw_SKILLS;
    return execFileSync("node", ["dist/index.js", "list", ...args], {
      encoding: "utf-8",
      env,
    });
  }

  before(() => {
    const root = mkdtempSync(join(tmpdir(), "sportsclaw-catalog-"));
    schemaDir = join(root, "schemas");
    emptyDir = join(root, "empty");
    mkdirSync(schemaDir, { recursive: true });
    mkdirSync(emptyDir, { recursive: true });
    for (const [name, count] of INSTALLED) {
      writeFileSync(
        join(schemaDir, `${name}.json`),
        JSON.stringify(fixtureSchema(name, count)),
        "utf-8"
      );
    }
  });

  after(() => {
    rmSync(join(schemaDir, ".."), { recursive: true, force: true });
  });

  it("emits parseable JSON with exact categories and totals", () => {
    const parsed = JSON.parse(runList(["--json"], schemaDir));

    assert.deepEqual(parsed.defaultSports, ["nba", "nfl"]);
    assert.deepEqual(parsed.optionalSports, ["esports"]);
    assert.deepEqual(parsed.defaultSupport, ["kalshi"]);
    assert.deepEqual(parsed.optionalSupport, ["polymarket-trading"]);
    assert.deepEqual(parsed.unknown, ["quidditch"]);
    assert.equal(parsed.totals.sports, 3);
    assert.equal(parsed.totals.support, 2);
    assert.equal(parsed.totals.schemas, 6);
    assert.equal(parsed.totals.tools, EXPECTED_TOOLS);
    assert.equal(parsed.schemaDir, schemaDir);
  });

  it("reports every valid installed schema even when runtime skills are filtered", () => {
    const parsed = JSON.parse(runList(["--json"], schemaDir, {
      SPORTSCLAW_SKILLS: "nba",
    }));
    assert.equal(parsed.totals.schemas, INSTALLED.length);
    assert.equal(parsed.totals.tools, EXPECTED_TOOLS);
    assert.deepEqual(parsed.defaultSports, ["nba", "nfl"]);
    assert.deepEqual(parsed.defaultSupport, ["kalshi"]);
  });

  it("emits an empty-but-valid JSON shape when nothing is installed", () => {
    const parsed = JSON.parse(runList(["--json"], emptyDir));

    assert.deepEqual(parsed.defaultSports, []);
    assert.deepEqual(parsed.optionalSports, []);
    assert.deepEqual(parsed.defaultSupport, []);
    assert.deepEqual(parsed.optionalSupport, []);
    assert.deepEqual(parsed.unknown, []);
    assert.equal(parsed.totals.schemas, 0);
    assert.equal(parsed.totals.tools, 0);
  });

  it("separates sports from support modules in human output", () => {
    const out = runList([], schemaDir);

    assert.match(out, /Sports/);
    assert.match(out, /Support/);
    assert.match(out, /Optional/);
    assert.match(out, /Unknown/);
    assert.match(out, /quidditch/);
    assert.match(out, /polymarket-trading/);
    assert.ok(
      out.includes("6") && out.includes(String(EXPECTED_TOOLS)),
      `expected schema and tool totals in:\n${out}`
    );
  });

  it("says schemas/modules — not sports only — when nothing is installed", () => {
    const out = runList([], emptyDir);
    assert.match(out, /schemas|modules/i);
    assert.doesNotMatch(out, /^No sport schemas installed\.$/m);
  });
});
