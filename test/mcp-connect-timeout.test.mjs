/**
 * MCP connect timeout: a server whose host accepts the TCP connection but never
 * answers (or drops packets) must not hold a turn. Before this bound, the SSE
 * handshake had no deadline, so one unreachable MCP server stalled the engine
 * right after `start` until the OS gave up on the socket (twice, with the retry).
 *
 * Uses a real local TCP server that accepts and never responds, and the real
 * compiled McpManager. HOME/cwd point at a temp dir.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const tmp = mkdtempSync(join(tmpdir(), "sportsclaw-mcp-connect-timeout-"));
process.env.HOME = tmp;
process.chdir(tmp);

const { McpManager, mcpConnectTimeoutMs } = await import("../dist/mcp.js");

const sockets = new Set();
const blackhole = createServer((socket) => { sockets.add(socket); });
await new Promise((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
const port = blackhole.address().port;

after(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((resolve) => blackhole.close(resolve));
});

describe("MCP connect timeout", () => {
  it("resolves the timeout from server config, then env, then the 10s default", () => {
    assert.equal(mcpConnectTimeoutMs({ url: "https://x/mcp/sse", connectTimeoutMs: 1234 }, {}), 1234);
    assert.equal(mcpConnectTimeoutMs({ url: "https://x/mcp/sse" }, { SPORTSCLAW_MCP_CONNECT_TIMEOUT_MS: "2500" }), 2500);
    assert.equal(mcpConnectTimeoutMs({ url: "https://x/mcp/sse" }, { SPORTSCLAW_MCP_CONNECT_TIMEOUT_MS: "junk" }), 10_000);
    assert.equal(mcpConnectTimeoutMs({ url: "https://x/mcp/sse", connectTimeoutMs: -1 }, {}), 10_000);
  });

  it("gives up on a silent SSE server within the bound and leaves no connection", async () => {
    process.env.SPORTSCLAW_MCP_SERVERS = JSON.stringify({
      silent: { url: `http://127.0.0.1:${port}/mcp/sse`, connectTimeoutMs: 300 },
    });
    const manager = new McpManager(false, true);
    const t0 = Date.now();
    await manager.connectAll();
    const elapsed = Date.now() - t0;
    // Two bounded attempts (300ms each) + the 2s retry backoff, with slack.
    assert.ok(elapsed < 4_500, `connectAll took ${elapsed}ms`);
    assert.equal(manager.getToolSpecs?.().length ?? 0, 0);
    await manager.disconnectAll();
  });
});
