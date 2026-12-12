import assert from "node:assert/strict";
import test from "node:test";
import { MemoryManager, PodMemoryStorage } from "../dist/memory.js";

const user = "synthetic-fan";
const agent = "fan-agent";
const profile = "# Teams\nWarriors";
const result = (value) => ({ isError: false, content: JSON.stringify({ data: { data: value } }) });

function makePod() {
  const rows = new Map();
  const calls = [];
  const failures = new Map();
  const mcp = {
    async callToolDirect(_server, tool, args) {
      calls.push(tool);
      if (failures.has(tool)) return failures.get(tool);
      switch (tool) {
        case "search_documents": {
          const match = rows.get(args.filters.name);
          return result(match ? [structuredClone(match)] : []);
        }
        case "create_document": {
          const row = { _id: String(rows.size + 1), value: structuredClone(args.content.value) };
          rows.set(args.name, row);
          return result({ _id: row._id });
        }
        case "update_document": {
          const row = [...rows.values()].find((item) => item._id === args.item_id);
          if (!row) return { isError: true, content: "missing" };
          row.value = structuredClone(args.content.value);
          return result({ _id: row._id });
        }
        default: throw new Error("unexpected tool");
      }
    },
  };
  return {
    calls, failures, rows,
    manager: (scope = agent) => new MemoryManager(user, new PodMemoryStorage(mcp, "machina"), scope),
  };
}

test("confirmed fan profile writes survive a fresh same-scope read and do not affect another agent", async () => {
  const pod = makePod();
  await pod.manager().writeFanProfile(profile);
  assert.equal(await pod.manager().readFanProfile(), profile);
  const updated = profile + "\n49ers";
  await pod.manager().writeFanProfile(updated);
  assert.equal(await pod.manager().readFanProfile(), updated);
  assert.equal(await pod.manager("another-agent").readFanProfile(), "");
  assert.equal(pod.rows.size, 1);
});

test("a failed lookup is not an empty document and does not permit a create", async () => {
  const pod = makePod();
  const manager = pod.manager();
  pod.failures.set("search_documents", { isError: true, content: "private detail" });
  await assert.rejects(manager.writeFanProfile(profile), { message: "Pod fan profile write was not acknowledged." });
  assert.equal(pod.calls.includes("create_document"), false);
  pod.failures.clear();
  await manager.writeFanProfile(profile);
  assert.equal(await pod.manager().readFanProfile(), profile);
});

for (const ack of [
  { isError: true, content: "private upstream text" },
  { isError: false, content: "not-json" },
  { isError: false, content: "{}" },
  { isError: false, content: '{"data":{"status":"error","data":{"_id":"1"}}}' },
  { isError: false, content: '{"data":{"data":{"_id":"wrong-id"}}}' },
]) {
  test("an unacknowledged update neither succeeds nor changes cached memory", async () => {
    const pod = makePod();
    const manager = pod.manager();
    await manager.writeFanProfile(profile);
    pod.failures.set("update_document", ack);
    await assert.rejects(manager.writeFanProfile("not persisted"), { message: "Pod fan profile write was not acknowledged." });
    assert.equal(await manager.readFanProfile(), profile);
    assert.equal(await pod.manager().readFanProfile(), profile);
  });
}

test("an unacknowledged create does not return success or poison a later retry", async () => {
  const pod = makePod();
  const manager = pod.manager();
  pod.failures.set("create_document", result({}));
  await assert.rejects(manager.writeFanProfile(profile), { message: "Pod fan profile write was not acknowledged." });
  assert.equal(await manager.readFanProfile(), "");
  pod.failures.clear();
  await manager.writeFanProfile(profile);
  assert.equal(await pod.manager().readFanProfile(), profile);
});

test("parallel after-answer writes on one adapter preserve both profile and context", async () => {
  const pod = makePod();
  const manager = pod.manager();
  await Promise.all([manager.writeFanProfile(profile), manager.writeContext("synthetic context")]);
  const fresh = pod.manager();
  assert.equal(await fresh.readFanProfile(), profile);
  assert.equal(await fresh.readContext(), "synthetic context");
  assert.equal(pod.rows.size, 1);
});
