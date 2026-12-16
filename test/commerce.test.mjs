import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { quote, transact } from "../dist/commerce.js";

const service = "fantasy",
  meter = "changes";
const openapi =
  "https://agents.machina.gg/zcj/test/services/fantasy/openapi.json";
function catalog() {
  const price = {
    serviceSlug: service,
    meterSlug: meter,
    unit: "call",
    unitSize: 1,
    defaultMaxQuantity: 1,
    priceUsd: "0.030000",
  };
  const listing = {
    slug: service,
    openapi,
    meters: [{ key: meter, unit: "call", plans: ["payg"] }],
  };
  const manifest = {
    acceptingOrders: true,
    services: [listing],
    plans: [
      {
        slug: "payg",
        basePriceUsd: "0.000000",
        minimumPurchaseUsd: "0.010000",
        billingMode: "payg",
        prices: [price],
      },
    ],
  };
  const operation = {
    "x-zeroclick-services": [service],
    "x-payment-info": {
      access: "payg",
      price: { currency: "USD", amount: "0.030000", mode: "fixed" },
    },
    requestBody: {
      content: {
        "application/json": {
          schema: { properties: { competition: { enum: ["nfl", "fpl"] } } },
        },
      },
    },
    responses: { 200: {} },
  };
  const read = async (url) => {
    if (url === "https://agents.machina.gg/manifest.json") return manifest;
    assert.equal(url, openapi);
    return { paths: { "/fantasy/v1/changes": { post: operation } } };
  };
  return { manifest, price, listing, operation, read };
}
test("Unlisted, mismatched or off-origin quotes are unavailable", async () => {
  for (const change of [
    (x) => (x.listing.openapi = "https://example.org/"),
    (x) => (x.manifest.services = []),
    (x) => (x.price.priceUsd = "0.040000"),
    (x) => (x.operation.requestBody = {}),
    (x) => (x.manifest.acceptingOrders = false),
  ]) {
    const x = catalog();
    change(x);
    assert.equal((await quote("nfl", x.read)).available, false);
  }
});
for (const cap of ["userMicros", "agentMicros"]) {
  test("Atomic one-shot simulation and " + cap, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "quotes-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const x = catalog(),
      now = Date.now();
    const run = (a, b) => transact(root, a, b, now, x.read);
    await writeFile(
      join(root, "limits.json"),
      JSON.stringify({
        agent: "a",
        user: "u",
        userMicros: 90000,
        agentMicros: 90000,
        [cap]: 30000,
        expires: now + 60000,
      }),
    );
    const ids = [];
    for (const input of ["private payload", "second"]) {
      const path = join(root, "input.json");
      await writeFile(path, JSON.stringify({ goal: "fpl", input }));
      ids.push((await run("request", path)).id);
    }
    assert.ok(
      !(await readFile(join(root, "rehearsal.json"), "utf8")).includes(
        "private payload",
      ),
    );
    x.price.priceUsd = "0.100000";
    await assert.rejects(run("approve", ids[0]), /Quote changed/);
    x.price.priceUsd = "0.030000";
    const results = await Promise.allSettled(
      ids.map((id) => run("approve", id)),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const id = ids[results.findIndex((r) => r.status === "fulfilled")];
    await assert.rejects(run("approve", id));
    await run("result", id + ":delivered:6000");
    await assert.rejects(run("result", id + ":delivered:6000"));
    await run("quote", "fpl");
    const report = await run("report");
    assert.deepEqual(report.discovery.fpl, { lookups: 1, listed: 1 });
    assert.equal(report.purchases, 0);
    assert.deepEqual(report.byGoal.fpl, {
      simulation: true,
      quotes: 2,
      approvals: 1,
      purchases: 0,
      simulatedDeliveries: 1,
      simulatedRevenueMicros: 30000,
      simulatedGrossMargin: 0.8,
    });
  });
}

test("Event quotes require a listing and the right selector", async () => {
  const x = catalog();
  assert.equal((await quote("compare", x.read)).available, false);
  x.listing.slug = x.price.serviceSlug = "event-intelligence";
  x.listing.openapi = openapi.replace("fantasy", x.listing.slug);
  x.listing.meters[0].key = x.price.meterSlug = "compare_event";
  x.operation["x-zeroclick-services"] = [x.listing.slug];
  const read = async (url) => url === x.listing.openapi
    ? { paths: { "/markets/v1/events/compare": { post: x.operation } } }
    : x.read(url);
  assert.equal((await quote("compare", read)).available, false);
  const required = ["sport", "league", "participant", "date"];
  x.operation.requestBody.content["application/json"].schema = {
    required, properties: Object.fromEntries(required.map(key => [key, {type: "string"}]))
  };
  assert.equal((await quote("compare", read)).available, true);
});

test("league and trend quotes stay unavailable until the seller lists their exact terms", async () => {
  for (const [goal, serviceName, path, fields] of [
    ["league_event_context", "league-intelligence", "/leagues/v1/get-event-context", ["league"]],
    ["market_movers", "sports-trends", "/trends/v1/market-movers", ["venue", "market_id", "outcome"]],
    ["player_trend", "sports-trends", "/trends/v1/player-trend", ["league", "player_id", "stat"]],
  ]) {
    const x = catalog();
    assert.equal((await quote(goal, x.read)).available, false);
    x.listing.slug = x.price.serviceSlug = serviceName;
    x.listing.openapi = openapi.replace("fantasy", serviceName);
    x.listing.meters[0].key = x.price.meterSlug = goal;
    x.operation["x-zeroclick-services"] = [serviceName];
    const read = async (url) => url === x.listing.openapi
      ? { paths: { [path]: { post: x.operation } } } : x.read(url);
    assert.equal((await quote(goal, read)).available, false);
    x.operation.requestBody.content["application/json"].schema = {
      required: fields, properties: Object.fromEntries(fields.map(key => [key, {type:"string"}]))
    };
    assert.equal((await quote(goal, read)).available, true);
  }
});

test("analysis quote requires explicit authorization, two markets and settlement terms", async () => {
  const x = catalog();
  const goal = "market_analysis";
  const service = "market-analysis";
  assert.equal((await quote(goal, x.read)).available, false);
  x.listing.slug = x.price.serviceSlug = service;
  x.listing.openapi = openapi.replace("fantasy", service);
  x.listing.meters[0].key = x.price.meterSlug = goal;
  x.operation["x-zeroclick-services"] = [service];
  const read = async (url) => url === x.listing.openapi
    ? { paths: { "/markets/v1/analyze": { post: x.operation } } } : x.read(url);
  const properties = {
    markets: {minItems: 2, maxItems: 2, items: {required: ["terms"]}},
    authorized_for_processing: {const: true}, threshold_bps: {type: "integer"},
  };
  x.operation.requestBody.content["application/json"].schema = {
    required: Object.keys(properties), properties,
  };
  assert.equal((await quote(goal, read)).available, false);
  x.price.priceUsd = x.operation["x-payment-info"].price.amount = "0.020000";
  assert.equal((await quote(goal, read)).available, true);
  properties.authorized_for_processing.const = false;
  assert.equal((await quote(goal, read)).available, false);
  properties.authorized_for_processing.const = true;
  properties.markets.items.required = [];
  assert.equal((await quote(goal, read)).available, false);
});
