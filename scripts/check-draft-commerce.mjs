// Offline integration check against the Templates draft and website preview.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { quote } from "../dist/commerce.js";

const [draft, preview] = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, "utf8")));
assert.equal(draft["x-publication"].approved, false);
assert.equal(preview.publishable, false);
const results = [];
for (const [goal, item] of Object.entries(preview.proposed)) {
  assert.equal(item.available, false);
  if (goal === "league_resolve") continue;
  const op = draft.paths[item.path].post;
  const [rate] = op["x-payment-info"].rates;
  const openapi = "https://agents.machina.gg/zcj/test/services/" + rate.service + "/openapi.json";
  const manifest = {
    acceptingOrders: true,
    services: [{ slug: rate.service, openapi, meters: [{ key: rate.meter, unit: rate.unit, plans: ["payg"] }] }],
    plans: [{
      slug: "payg", basePriceUsd: "0.000000", minimumPurchaseUsd: "0.010000", billingMode: "payg",
      prices: [{ serviceSlug: rate.service, meterSlug: rate.meter, unit: rate.unit,
        unitSize: rate.unitSize, defaultMaxQuantity: 1, priceUsd: rate.priceUsd }],
    }],
  };
  const result = await quote(goal, async url => {
    if (url === "https://agents.machina.gg/manifest.json") return manifest;
    assert.equal(url, openapi);
    return draft;
  });
  assert.equal(result.available, true, goal);
  assert.equal(result.usd, item.proposedUsd);
  assert.equal(result.meter, item.meter);
  assert.equal(result.service, item.service);
  assert.equal(result.requiresApproval, true);
  assert.equal(result.paid, false);
  results.push({ goal, usd: result.usd });
}
assert.equal(results.length, draft.paths["/markets/v1/analyze"] ? 1 : 7);
console.log(JSON.stringify({ simulated: true, results }, null, 2));
