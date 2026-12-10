/**
 * PodMemoryStorage first load for a user with no consolidated doc: the old
 * per-type lookups run together, not one pod round trip after another.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PodMemoryStorage } from "../dist/memory.js";

function slowPod({ delayMs = 40, oldDocs = {} } = {}) {
  let inFlight = 0;
  let peak = 0;
  const searches = [];
  const callToolDirect = async (_server, toolName, args) => {
    if (toolName !== "search_documents") return { isError: false, content: JSON.stringify({ data: { data: { _id: "new" } } }) };
    searches.push(args.filters?.name);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, delayMs));
    inFlight--;
    const text = oldDocs[args.filters?.name];
    const data = text ? [{ _id: `id-${args.filters.name}`, value: { text } }] : [];
    return { isError: false, content: JSON.stringify({ data: { data } }) };
  };
  return { mcpManager: { callToolDirect }, searches, peak: () => peak };
}

describe("PodMemoryStorage first load", () => {
  it("looks up every old doc type at once", async () => {
    const pod = slowPod({ delayMs: 40 });
    const storage = new PodMemoryStorage(pod.mcpManager, "machina-test");
    const started = Date.now();
    assert.equal(await storage.read("new-user", "SOUL.md"), "");
    const elapsed = Date.now() - started;
    assert.equal(pod.searches.length, 9, "consolidated doc, 7 old types and today's log");
    assert.ok(pod.peak() >= 8, `old lookups ran together (peak ${pod.peak()})`);
    assert.ok(elapsed < 40 * 4, `two round trips, not nine (${elapsed} ms)`);
  });

  it("still migrates what the old docs hold", async () => {
    const pod = slowPod({ delayMs: 1, oldDocs: { "memory-old-user-soul": "likes the Lakers" } });
    const storage = new PodMemoryStorage(pod.mcpManager, "machina-test");
    assert.match(await storage.read("old-user", "SOUL.md"), /likes the Lakers/);
  });
});
