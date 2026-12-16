// Run after npm run build. Read public catalog documents and simulate one delivery.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transact } from "../dist/commerce.js";

const root = await mkdtemp(join(tmpdir(), "commerce-rehearsal-"));
try {
  const docs = new Map();
  async function read(url) {
    const parsed = new URL(url);
    if (parsed.origin !== "https://agents.machina.gg" ||
        (parsed.pathname !== "/manifest.json" && !parsed.pathname.endsWith("/openapi.json")))
      throw new Error("Unexpected catalog URL");
    if (!docs.has(url)) {
      const res = await fetch(url, {method: "GET", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000)});
      if (!res.ok) throw new Error("Catalog unavailable");
      docs.set(url, await res.json());
    }
    return docs.get(url);
  }
  const run = (action, arg) => transact(root, action, arg, Date.now(), read);
  for (const goal of Object.keys((await run("report")).byGoal)) await run("quote", goal);
  const cap = 50000;
  await writeFile(join(root, "limits.json"), JSON.stringify({
    user: "sample", agent: "sample", userMicros: cap, agentMicros: cap, expires: Date.now() + 60000,
  }));
  const path = join(root, "request.json");
  await writeFile(path, JSON.stringify({goal: "snapshot", input: "synthetic example"}));
  const offer = await run("request", path);
  if (offer.id) {
    docs.clear();
    await run("approve", offer.id);
    await run("result", offer.id + ":delivered:unknown");
  }
  const report = await run("report");
  console.log(JSON.stringify(report, null, 2));
  if (report.purchases || report.simulatedDeliveries !== 1) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
