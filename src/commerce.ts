// Read-only catalog and local purchase rehearsal. No checkout or wallet access.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";

const manifestUrl = "https://agents.machina.gg/manifest.json";
const candidateKeys: Record<string, string[]> = {
  league_schedule: ["league"],
  league_standings: ["league"],
  league_injuries: ["league"],
  league_event_context: ["league"],
  market_history: ["venue", "market_id", "outcome"],
  market_movers: ["venue", "market_id", "outcome"],
  player_trend: ["league", "player_id", "stat"],
};
const operations = {
  market_analysis: ["market-analysis", "market_analysis", "/markets/v1/analyze", "call"],
  league_schedule: ["league-intelligence", "league_schedule", "/leagues/v1/get-schedule", "call"],
  league_standings: ["league-intelligence", "league_standings", "/leagues/v1/get-standings", "call"],
  league_injuries: ["league-intelligence", "league_injuries", "/leagues/v1/get-injuries", "call"],
  league_event_context: ["league-intelligence", "league_event_context", "/leagues/v1/get-event-context", "call"],
  market_history: ["sports-trends", "market_history", "/trends/v1/market-history", "call"],
  market_movers: ["sports-trends", "market_movers", "/trends/v1/market-movers", "call"],
  player_trend: ["sports-trends", "player_trend", "/trends/v1/player-trend", "call"],

  wc_resolve: ["match-context", "resolve", "/world-cup/v1/resolve", "call"],
  wc_schedule: ["match-context", "schedule", "/world-cup/v1/get-schedule", "call"],
  wc_event_context: ["match-context", "event_context", "/world-cup/v1/get-event-context", "call"],
  wc_standings: ["match-context", "standings", "/world-cup/v1/get-standings", "call"],
  wc_squads: ["match-context", "squads", "/world-cup/v1/get-squads", "call"],
  wc_injuries: ["match-context", "injuries", "/world-cup/v1/get-injuries", "call"],
  wc_player_performance: ["match-context", "player_performance", "/world-cup/v1/get-player-performance-context", "call"],
  wc_match_forecast: ["forecasts", "match_forecast", "/world-cup/v1/get-match-forecast", "call"],
  wc_backtest: ["forecasts", "backtest", "/world-cup/v1/backtest-forecasts", "call"],
  wc_match_recap: ["finished-content", "match_recap", "/world-cup/v1/skills/match-recap", "call"],
  wc_player_spotlight: ["finished-content", "player_spotlight", "/world-cup/v1/skills/player-spotlight", "call"],
  schedule: ["event-intelligence", "event_schedule", "/markets/v1/events/schedule", "call"],
  resolve: ["event-intelligence", "resolve_event", "/markets/v1/events/resolve", "call"],
  compare: ["event-intelligence", "compare_event", "/markets/v1/events/compare", "call"],

  nfl: ["fantasy", "changes", "/fantasy/v1/changes", "call"],
  fpl: ["fantasy", "changes", "/fantasy/v1/changes", "call"],
  snapshot: [
    "market-link-snapshot",
    "market_link_snapshot",
    "/markets/v1/link-snapshot",
    "snapshot",
  ],
} as const;
type Goal = keyof typeof operations;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

async function readPublic(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Catalog unavailable");
  return response.json();
}

export async function quote(goal: Goal, read = readPublic) {
  if (!Object.hasOwn(operations, goal))
    throw new Error("Choose a supported commerce goal");
  const [service, meter, path, unit] = operations[goal];
  const unavailable = { goal, available: false, paid: false } as const;
  const manifest = await read(manifestUrl);
  const services = manifest.services.filter(
    (s: { slug: string }) => s.slug === service,
  );
  const plans = manifest.plans.filter(
    (p: { slug: string }) => p.slug === "payg",
  );
  if (
    manifest.acceptingOrders !== true ||
    services.length !== 1 ||
    plans.length !== 1
  )
    return unavailable;
  const [listing] = services;
  const [plan] = plans;
  const meters = listing.meters.filter((m: { key: string }) => m.key === meter);
  const prices = plan.prices.filter(
    (p: { serviceSlug: string; meterSlug: string }) =>
      p.serviceSlug === service && p.meterSlug === meter,
  );
  if (
    prices.length !== 1 ||
    meters.length !== 1 ||
    meters[0].unit !== unit ||
    !Array.isArray(meters[0].plans) ||
    !meters[0].plans.includes("payg") ||
    plan.billingMode !== "payg" ||
    plan.basePriceUsd !== "0.000000" ||
    typeof plan.minimumPurchaseUsd !== "string" ||
    !/^\d+\.\d{6}$/.test(plan.minimumPurchaseUsd)
  )
    return unavailable;
  const [price] = prices;
  if (
    price.unit !== unit ||
    price.unitSize !== 1 ||
    price.defaultMaxQuantity !== 1 ||
    typeof price.priceUsd !== "string" ||
    !/^\d+\.\d{6}$/.test(price.priceUsd)
  )
    return unavailable;
  const micros = Number(price.priceUsd.replace(".", ""));
  if (
    !positive(micros) ||
    typeof listing.openapi !== "string" ||
    !/^https:\/\/agents\.machina\.gg\/zcj\/[A-Za-z0-9_-]+\/services\/[a-z-]+\/openapi\.json$/.test(
      listing.openapi,
    ) ||
    !listing.openapi.endsWith("/" + service + "/openapi.json")
  )
    return unavailable;
  const schema = await read(listing.openapi);
  const op = schema.paths?.[path]?.post;
  const payment = op?.["x-payment-info"];
  const input = op?.requestBody?.content?.["application/json"]?.schema;
  const ref = input?.$ref;
  const body = candidateKeys[goal] && typeof ref === "string" && /^#\/components\/schemas\/[A-Za-z0-9_-]+$/.test(ref)
    ? schema.components?.schemas?.[ref.split("/").pop()!]
    : input;
  if (
    payment?.access !== "payg" ||
    payment.price?.currency !== "USD" ||
    payment.price.mode !== "fixed" ||
    payment.price.amount !== price.priceUsd ||
    JSON.stringify(op["x-zeroclick-services"]) !== JSON.stringify([service]) ||
    !op.responses?.["200"] ||
    !body ||
    (goal === "market_analysis" && (
      price.priceUsd !== "0.020000" ||
      !["markets","threshold_bps","authorized_for_processing"].every(key => Array.isArray(body.required) && body.required.includes(key)) ||
      body.properties?.authorized_for_processing?.const !== true ||
      body.properties?.markets?.minItems !== 2 || body.properties?.markets?.maxItems !== 2 ||
      !Array.isArray(body.properties?.markets?.items?.required) ||
      !body.properties.markets.items.required.includes("terms")
    )) ||
    (candidateKeys[goal] && !candidateKeys[goal].every((key) =>
      Array.isArray(body.required) && body.required.includes(key) && body.properties?.[key]?.type === "string")) ||
    (service === "event-intelligence" &&
      !(goal === "schedule" ? ["sport", "league", "date"] : ["sport", "league", "date", "participant"])
        .every((key) => Array.isArray(body.required) && body.required.includes(key) && body.properties?.[key]?.type === "string")) ||
    (service === "fantasy" &&
      (!Array.isArray(body.properties?.competition?.enum) ||
        !body.properties.competition.enum.includes(goal)))
  )
    return unavailable;
  return {
    goal,
    available: true,
    service,
    meter,
    unit,
    micros,
    usd: price.priceUsd,
    minimumFundingUsd: plan.minimumPurchaseUsd,
    paid: false,
    schemaHash: hash(JSON.stringify(op)),
    coverage: "listing_only",
    requiresApproval: true,
  } as const;
}

type Limit = {
  user: string;
  agent: string;
  userMicros: number;
  agentMicros: number;
  expires: number;
};
type Entry = {
  user: string;
  agent: string;
  goal: Goal;
  micros: number;
  binding: string;
  expires: number;
  approved?: number;
  delivery?: {
    success: boolean;
    costMicros: number | null;
    billedMicros: number;
  };
};

function metrics(all: Entry[]) {
  const delivered = all.filter((e) => e.delivery?.success);
  const revenue = all.reduce((n, e) => n + (e.delivery?.billedMicros ?? 0), 0);
  const known = all.filter((e) => e.delivery && e.delivery.costMicros !== null);
  return {
    simulation: true,
    quotes: all.length,
    approvals: all.filter((e) => e.approved).length,
    purchases: 0,
    simulatedDeliveries: delivered.length,
    simulatedRevenueMicros: revenue,
    simulatedGrossMargin:
      revenue && all.every((e) => !e.approved || known.includes(e))
        ? 1 - known.reduce((n, e) => n + e.delivery!.costMicros!, 0) / revenue
        : null,
  };
}

// This rehearsal ledger never authorizes production spending.
export async function transact(
  root: string,
  action: string,
  arg: string,
  now = Date.now(),
  read = readPublic,
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(root, { retries: 3 });
  try {
    const path = join(root, "rehearsal.json");
    const entries: Record<string, Entry> = JSON.parse(
      await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return "{}";
        throw e;
      }),
    );
    const all = Object.values(entries);
    const discoveryPath = join(root, "discovery.json");
    if (action === "report" || action === "quote") {
      const counters: Record<string, { lookups: number; listed: number }> =
        JSON.parse(
          await readFile(discoveryPath, "utf8").catch(
            (e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT") return "{}";
              throw e;
            },
          ),
        );
      if (action === "report")
        return {
          ...metrics(all),
          discovery: counters,
          byGoal: Object.fromEntries(
            Object.keys(operations).map((goal) => [
              goal,
              metrics(all.filter((e) => e.goal === goal)),
            ]),
          ),
        };
      const offer = await quote(arg as Goal, read);
      const counts = (counters[offer.goal] ??= { lookups: 0, listed: 0 });
      counts.lookups++;
      if (offer.available) counts.listed++;
      await writeFile(discoveryPath + ".new", JSON.stringify(counters), {
        mode: 0o600,
      });
      await rename(discoveryPath + ".new", discoveryPath);
      return offer;
    }
    const settings: Limit = JSON.parse(
      await readFile(join(root, "limits.json"), "utf8"),
    );
    if (
      ![settings.user, settings.agent].every(
        (v) => typeof v === "string" && v.trim(),
      ) ||
      ![settings.expires, settings.agentMicros, settings.userMicros].every(
        positive,
      ) ||
      settings.expires <= now
    )
      throw new Error("Invalid or expired limits");
    const user = hash(settings.user),
      agent = hash(settings.agent);
    const commit = async () => {
      await writeFile(path + ".new", JSON.stringify(entries), { mode: 0o600 });
      await rename(path + ".new", path);
    };
    if (action === "request") {
      const { goal, input } = JSON.parse(await readFile(arg, "utf8"));
      if (typeof input !== "string" || !input.trim())
        throw new Error("Missing request identity");
      const offer = await quote(goal, read);
      if (!offer.available) return offer;
      const binding = hash(JSON.stringify(offer));
      const id = hash(
        JSON.stringify([user, agent, binding, input, Math.floor(now / 300000)]),
      );
      if (!entries[id]) {
        entries[id] = {
          user,
          agent,
          goal,
          binding,
          micros: offer.micros,
          expires: Math.min(settings.expires, now + 300000),
        };
        await commit();
      }
      return { simulation: true, id, offer, expires: entries[id].expires };
    }
    const [id, verdict, cost] = arg.split(":");
    const e = entries[id];
    if (
      !/^[a-f0-9]{64}$/.test(id) ||
      !e ||
      e.user !== user ||
      e.agent !== agent ||
      e.delivery
    )
      throw new Error("Unknown or consumed request");
    if (action === "approve") {
      if (e.approved || now >= e.expires)
        throw new Error("Expired or consumed quote");
      const fresh = await quote(e.goal, read);
      if (
        !fresh.available ||
        hash(JSON.stringify(fresh)) !== e.binding ||
        Date.now() >= e.expires
      )
        throw new Error("Quote changed");
      const reserved = all.filter((x) => x.approved);
      const sum = (items: Entry[]) =>
        items.reduce((n, x) => n + x.micros, e.micros);
      if (
        sum(reserved.filter((x) => x.user === user)) > settings.userMicros ||
        sum(reserved.filter((x) => x.agent === agent)) > settings.agentMicros
      )
        throw new Error("Budget exceeded");
      e.approved = now;
    } else if (action === "result") {
      if (
        !e.approved ||
        !["delivered", "failed", "correction"].includes(verdict) ||
        !(
          cost === "unknown" ||
          (/^\d+$/.test(cost) && Number.isSafeInteger(Number(cost)))
        )
      )
        throw new Error("Invalid simulated outcome");
      e.delivery = {
        success: verdict !== "failed",
        costMicros: cost === "unknown" ? null : Number(cost),
        billedMicros: verdict === "delivered" ? e.micros : 0,
      };
    } else throw new Error("Unknown operation");
    await commit();
    return { simulation: true, paid: false, id, action };
  } finally {
    await release();
  }
}

export async function commerceCommand(args: string[]) {
  const [action, arg] = args;
  const root = join(homedir(), ".sportsclaw", "commerce");
  const result = await transact(root, action, arg);
  console.log(JSON.stringify(result));
}
