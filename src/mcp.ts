/**
 * sportsclaw Engine — MCP Client Manager
 *
 * Connects to external MCP servers (e.g. Machina Core) via SSE/HTTP transport,
 * discovers their tools, and converts them to sportsclaw ToolSpec format.
 *
 * Configuration comes from (highest priority first):
 *   - Env var SPORTSCLAW_MCP_SERVERS (JSON)
 *   - mcp.json in the working directory
 *   - ~/.sportsclaw/mcp.json (managed by `sportsclaw mcp add`)
 *
 * Token resolution: if a server config has no auth header, the manager looks
 * for SPORTSCLAW_MCP_TOKEN_<SERVER_NAME_UPPER> in the environment.
 *
 * Resilience features:
 *   - Per-server call timeout (configurable, default 30s)
 *   - Circuit breaker (3 consecutive failures → fast-fail for 60s)
 *   - Error classification with LLM-actionable hints
 *   - Connection retry with 2s backoff on initial connect
 *   - User context propagation via X-SportsClaw-User header
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolSpec, McpServerConfig } from "./types.js";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Persistent MCP config at ~/.sportsclaw/mcp.json
// ---------------------------------------------------------------------------

const MCP_CONFIG_DIR = join(homedir(), ".sportsclaw");
const MCP_CONFIG_PATH = join(MCP_CONFIG_DIR, "mcp.json");

/**
 * Env-var key holding a server's bearer token. This is the contract between the
 * writer (`mcp add` / `machina connect`) and the reader (`resolveTokens`) — keep
 * it single-source so the two can never drift.
 */
export function mcpEnvKey(name: string): string {
  return `SPORTSCLAW_MCP_TOKEN_${name.replace(/-/g, "_").toUpperCase()}`;
}

/** A server name is safe to use as a config key, env-key segment, and cache filename. */
export function isValidMcpServerName(name: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(name);
}

/**
 * If a *different* existing server resolves to the same env-key as `name`,
 * return its name. mcpEnvKey folds case and `-`/`_`, so "my-pod" and "my_pod"
 * share one token slot — registering both would make resolveTokens inject one
 * pod's token into requests for the other. Callers reject the collision.
 */
export function envKeyCollision(
  name: string,
  configs: Record<string, McpServerConfig>
): string | null {
  const key = mcpEnvKey(name);
  for (const existing of Object.keys(configs)) {
    if (existing !== name && mcpEnvKey(existing) === key) return existing;
  }
  return null;
}

export type ConnectBundleResult =
  | { ok: true; name: string; url: string; token: string; durable: boolean }
  | { ok: false; error: string; hint?: string };

/**
 * Validate the JSON bundle from `machina connect --json --reveal --mint` before
 * it is persisted. Pure — no IO, no process exit; the caller maps the result to
 * console output. `bundle` is the parsed stdout (or null if it wasn't JSON);
 * `configs` is the current mcp.json so a token-slot collision can be rejected.
 * On success returns the normalized, registration-ready connection.
 */
export function validateConnectBundle(
  bundle: Record<string, unknown> | null,
  configs: Record<string, McpServerConfig>
): ConnectBundleResult {
  if (!bundle || bundle.error) {
    return {
      ok: false,
      error: `Could not connect: ${String(bundle?.error ?? "unexpected output from machina connect")}`,
    };
  }

  // Untrusted external JSON — narrow by runtime type, never `as`, so a
  // non-string field can't slip through coercion.
  const name = typeof bundle.name === "string" ? bundle.name : undefined;
  const url = typeof bundle.url === "string" ? bundle.url : undefined;
  const token = typeof bundle.token === "string" ? bundle.token : undefined;
  const header = typeof bundle.auth_header === "string" ? bundle.auth_header : "X-Api-Token";
  const durable = bundle.durable === true;

  if (!name || !url) {
    return { ok: false, error: "machina connect did not return a usable url/name." };
  }

  // The minted token is sent to `url` as a bearer header, so refuse a url we
  // can't parse or one that would send the secret in cleartext to a remote host
  // (http is allowed only for loopback dev pods).
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, error: `machina connect returned an unparseable url ("${url}").` };
  }
  const isLoopback =
    parsedUrl.hostname === "localhost" ||
    parsedUrl.hostname === "127.0.0.1" ||
    parsedUrl.hostname === "::1";
  if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && isLoopback)) {
    return { ok: false, error: `Refusing to send the token to a non-HTTPS url ("${url}").` };
  }

  if (!token) {
    return {
      ok: false,
      error: "machina connect returned no token.",
      hint: "Retry, or check `machina connect --reveal`.",
    };
  }
  // `name` becomes the mcp.json key, the env-key segment, AND a tool-cache
  // filename — validate it the same way `mcp add` does (no path traversal).
  if (!isValidMcpServerName(name)) {
    return { ok: false, error: `machina connect returned an invalid pod name ("${name}").` };
  }
  // The token is written verbatim into ~/.sportsclaw/.env — a newline would
  // inject additional dotenv lines, so refuse one.
  if (/[\r\n]/.test(token)) {
    return { ok: false, error: "machina connect returned a malformed token (contains a newline)." };
  }
  // We pass --mint, so a durable X-Api-Token is expected. Refuse any other
  // header rather than writing a secret into mcp.json.
  if (header.toLowerCase() !== "x-api-token") {
    return {
      ok: false,
      error: `Unexpected auth header from machina connect ("${header}"); expected X-Api-Token.`,
      hint: "Upgrade machina-cli (pip install --upgrade machina-cli) and retry.",
    };
  }
  // A different existing server folding to the same token slot would make
  // resolveTokens inject one pod's token for the other.
  const collision = envKeyCollision(name, configs);
  if (collision) {
    return {
      ok: false,
      error: `Pod name "${name}" shares a token slot with existing server "${collision}".`,
      hint: `Remove "${collision}" first (sportsclaw mcp remove ${collision}), or connect under a distinct name.`,
    };
  }

  return { ok: true, name, url, token, durable };
}

export interface McpServerSummary {
  name: string;
  provider: string;
  url: string;
  hasToken: boolean;
}

/**
 * Agent-facing, secret-free summary of the configured MCP servers — so the
 * agent (via get_agent_config) can see which pods are wired without being able
 * to read or mutate them. Never includes the token itself, only whether one is
 * resolvable (env var or an inline auth header), mirroring resolveTokens.
 */
export function summarizeMcpServers(
  configs: Record<string, McpServerConfig> = loadMcpConfigs(),
  env: NodeJS.ProcessEnv = process.env
): McpServerSummary[] {
  return Object.entries(configs).map(([name, c]) => ({
    name,
    provider: c.provider ?? "custom",
    url: c.url,
    hasToken:
      !!env[mcpEnvKey(name)] ||
      !!(c.headers &&
        Object.keys(c.headers).some(
          (h) => h.toLowerCase() === "authorization" || h.toLowerCase() === "x-api-token"
        )),
  }));
}

/** Load the user-managed MCP config from ~/.sportsclaw/mcp.json */
export function loadMcpConfigs(): Record<string, McpServerConfig> {
  if (!existsSync(MCP_CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(MCP_CONFIG_PATH, "utf-8")) as Record<string, McpServerConfig>;
  } catch {
    return {};
  }
}

/** Save MCP server configs to ~/.sportsclaw/mcp.json */
export function saveMcpConfigs(configs: Record<string, McpServerConfig>): void {
  if (!existsSync(MCP_CONFIG_DIR)) {
    mkdirSync(MCP_CONFIG_DIR, { recursive: true });
  }
  // Atomic write: a crash/ENOSPC mid-write would tear mcp.json, and loadMcpConfigs
  // swallows a parse error as {} — silently dropping every server. Write to a
  // same-dir temp then rename (atomic on one filesystem). Matches token-ledger.ts.
  const tmp = `${MCP_CONFIG_PATH}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(configs, null, 2) + "\n", "utf-8");
    renameSync(tmp, MCP_CONFIG_PATH);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* tmp may not exist */ }
    throw e;
  }
  clearToolCache(); // Invalidate cache on config change
}

/** Remove an MCP server from ~/.sportsclaw/mcp.json. Returns true if found. */
export function removeMcpConfig(name: string): boolean {
  const configs = loadMcpConfigs();
  if (!(name in configs)) return false;
  delete configs[name];
  saveMcpConfigs(configs);
  return true;
}

/** Get the path to the MCP config file */
export function getMcpConfigPath(): string {
  return MCP_CONFIG_PATH;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface McpConnection {
  client: Client;
  serverName: string;
  /** Circuit breaker: consecutive failure count */
  failures: number;
  /** Circuit breaker: timestamp of last failure (ms since epoch) */
  lastFailureAt: number;
}

export interface PodCapabilities {
  workflows: Array<{ name: string; description?: string }>;
  agents: Array<{ name: string; description?: string }>;
  connectors: Array<{ name: string; description?: string }>;
  discoveredAt: number;
}

/**
 * The Machina "harness" durable agentic turn loop is provisioned on a pod as an
 * agent named `loop-runner` (driven via `execute_agent`, state in `harness_session`
 * documents). Its presence is how we know a connected pod can run durable,
 * resumable, multi-turn tasks on our behalf.
 */
export const LOOP_RUNNER_AGENT = "loop-runner";

/**
 * Find the first server whose discovered pod inventory exposes the Machina
 * durable loop (the `loop-runner` agent). Pure over already-discovered
 * capabilities so it is unit-testable without a live connection.
 */
export function findLoopServer(
  podCaps: Map<string, PodCapabilities>
): string | undefined {
  for (const [server, caps] of podCaps) {
    if (caps.agents.some((a) => a.name === LOOP_RUNNER_AGENT)) {
      return server;
    }
  }
  return undefined;
}

/**
 * Parse a Machina search-tool result (search_workflows / search_agents /
 * connector_search) into `{name, description?}` entries.
 *
 * Machina's MCP wraps results as `{ data: { data: [...] } }` (an envelope inside
 * the tool's own `data`), so a single `.data` unwrap leaves an object, not an
 * array — which silently yielded an empty pod inventory. This unwraps the inner
 * envelope as well. Pure + exported so it is unit-testable without a connection.
 */
export function parseEntityList(content: string): Array<{ name: string; description?: string }> {
  try {
    const data = JSON.parse(content);
    let items: unknown = data?.data ?? data?.results ?? (Array.isArray(data) ? data : []);
    // Unwrap the inner `{ data: [...] }` / `{ results: [...] }` envelope.
    if (items && !Array.isArray(items) && typeof items === "object") {
      const inner = items as Record<string, unknown>;
      items = Array.isArray(inner.data) ? inner.data : Array.isArray(inner.results) ? inner.results : items;
    }
    if (!Array.isArray(items)) return [];
    return items
      .filter((item: Record<string, unknown>) => item && item.name)
      .map((item: Record<string, unknown>) => ({
        name: item.name as string,
        ...(item.description ? { description: item.description as string } : {}),
      }))
      .slice(0, 50);
  } catch {
    return [];
  }
}

interface ToolCacheEntry {
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  capabilities?: PodCapabilities;
  cachedAt: number;
  configHash: string;
}

export type McpErrorCode =
  | "timeout"
  | "auth_failed"
  | "rate_limited"
  | "server_error"
  | "connection_failed"
  | "not_found"
  | "circuit_open"
  | "unknown";

// ---------------------------------------------------------------------------
// MCP Manager
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tool Discovery Cache
// ---------------------------------------------------------------------------

const TOOL_CACHE_DIR = join(MCP_CONFIG_DIR, "mcp-cache");
const TOOL_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * The single internal-only policy predicate. Fails closed: only an absent or
 * literal `false` value is public, so a malformed value ("false", 0, null, …)
 * can never accidentally expose a private server's tools.
 */
export function isInternalOnly(config: McpServerConfig | undefined): boolean {
  const value = (config as { internalOnly?: unknown } | undefined)?.internalOnly;
  return value !== undefined && value !== false;
}

function configHash(config: McpServerConfig): string {
  // Simple hash: JSON of url + tools whitelist (+ internal-only policy, only
  // when set, so default servers keep their existing cache identity).
  return Buffer.from(
    JSON.stringify({
      url: config.url,
      tools: config.tools ?? [],
      ...(isInternalOnly(config) ? { internalOnly: true } : {}),
    })
  ).toString("base64url");
}

/** Clear the MCP tool discovery cache. Called on config change or --refresh-mcp. */
export function clearToolCache(): void {
  try {
    if (!existsSync(TOOL_CACHE_DIR)) return;
    for (const file of readdirSync(TOOL_CACHE_DIR)) {
      if (file.endsWith(".json")) {
        unlinkSync(join(TOOL_CACHE_DIR, file));
      }
    }
  } catch {
    // Best-effort
  }
}

/** Per-server `connectTimeoutMs`, else SPORTSCLAW_MCP_CONNECT_TIMEOUT_MS, else 10s. */
export function mcpConnectTimeoutMs(config: McpServerConfig, env: NodeJS.ProcessEnv = process.env): number {
  const own: unknown = config.connectTimeoutMs;
  if (typeof own === "number" && Number.isFinite(own) && own > 0) return own;
  const fromEnv = Number(env.SPORTSCLAW_MCP_CONNECT_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return McpManager.DEFAULT_CONNECT_TIMEOUT_MS;
}

export class McpManager {
  private static readonly DEFAULT_CALL_TIMEOUT_MS = 30_000;
  private static readonly CIRCUIT_BREAKER_THRESHOLD = 3;
  private static readonly CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;
  private static readonly CONNECT_RETRY_DELAY_MS = 2_000;
  /**
   * Upper bound for one connect attempt (transport handshake + tool discovery).
   * Without it, an unreachable host whose packets are dropped holds the whole
   * turn until the OS gives up on the TCP connect (~2 min, twice with the retry).
   */
  static readonly DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

  private configs: Record<string, McpServerConfig> = {};
  private connections = new Map<string, McpConnection>();
  private toolSpecs: ToolSpec[] = [];
  /** Maps prefixed tool name → { serverName, originalToolName } */
  private routeMap = new Map<string, { serverName: string; toolName: string }>();
  private podCaps = new Map<string, PodCapabilities>();
  private verbose: boolean;
  private userId?: string;
  private forceRefresh: boolean;

  constructor(verbose = false, forceRefresh = false) {
    this.verbose = verbose;
    this.forceRefresh = forceRefresh;
    this.configs = this.loadConfigs();
  }

  /** Number of configured MCP servers */
  get serverCount(): number {
    return Object.keys(this.configs).length;
  }

  /** Get health details of all configured MCP servers */
  getHealthDetails(): Array<{ name: string; connected: boolean; url: string; failures: number; toolsDiscovered: number }> {
    const result: Array<{ name: string; connected: boolean; url: string; failures: number; toolsDiscovered: number }> = [];
    for (const [name, config] of Object.entries(this.configs)) {
      const conn = this.connections.get(name);
      const toolsCount = this.toolSpecs.filter(t => t.name.startsWith(`mcp__${name}__`)).length;
      result.push({
        name,
        connected: !!conn,
        url: config.url,
        failures: conn?.failures ?? 0,
        toolsDiscovered: toolsCount,
      });
    }
    return result;
  }

  /** Set the user ID for MCP request context propagation */
  setUserId(id: string | undefined): void {
    this.userId = id;
  }

  // -------------------------------------------------------------------------
  // Config loading
  // -------------------------------------------------------------------------

  private loadConfigs(): Record<string, McpServerConfig> {
    // Start with persistent user config (~/.sportsclaw/mcp.json)
    const base = loadMcpConfigs();

    // Layer on working-directory mcp.json (overrides user config per-server)
    try {
      const raw = readFileSync("mcp.json", "utf-8");
      const local = JSON.parse(raw) as Record<string, McpServerConfig>;
      Object.assign(base, local);
      if (this.verbose) {
        console.error(
          `[sportsclaw] mcp: loaded ${Object.keys(local).length} server(s) from ./mcp.json`
        );
      }
    } catch {
      // No local mcp.json — that's fine
    }

    // Env var wins over everything (full override)
    const envJson = process.env.SPORTSCLAW_MCP_SERVERS;
    if (envJson) {
      try {
        const envConfigs = JSON.parse(envJson) as Record<string, McpServerConfig>;
        Object.assign(base, envConfigs);
        if (this.verbose) {
          console.error(
            `[sportsclaw] mcp: loaded ${Object.keys(envConfigs).length} server(s) from env`
          );
        }
      } catch (err) {
        console.error(
          `[sportsclaw] mcp: invalid SPORTSCLAW_MCP_SERVERS JSON: ${err instanceof Error ? err.message : err}`
        );
      }
    }

    if (Object.keys(base).length > 0 && this.verbose) {
      console.error(
        `[sportsclaw] mcp: ${Object.keys(base).length} server(s) configured total`
      );
    }

    return Object.keys(base).length > 0 ? this.resolveTokens(base) : {};
  }

  /**
   * For each server, if no auth headers are set, look for
   * SPORTSCLAW_MCP_TOKEN_<SERVER_NAME_UPPER> in env.
   */
  private resolveTokens(
    configs: Record<string, McpServerConfig>
  ): Record<string, McpServerConfig> {
    for (const [name, config] of Object.entries(configs)) {
      const hasAuth =
        config.headers &&
        Object.keys(config.headers).some(
          (h) => h.toLowerCase() === "authorization" || h.toLowerCase() === "x-api-token"
        );

      if (!hasAuth) {
        const envKey = mcpEnvKey(name);
        const token = process.env[envKey];
        if (token) {
          config.headers = { ...config.headers, "X-Api-Token": token };
          if (this.verbose) {
            console.error(`[sportsclaw] mcp: resolved token for "${name}" from ${envKey}`);
          }
        }
      }
    }
    return configs;
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  /** Connect to all configured MCP servers. Non-fatal: logs and skips failures. */
  async connectAll(): Promise<void> {
    const entries = Object.entries(this.configs);
    if (entries.length === 0) return;

    const results = await Promise.allSettled(
      entries.map(([name, config]) => this.connectOne(name, config))
    );

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const name = entries[i][0];
      if (result.status === "rejected") {
        console.error(
          `[sportsclaw] mcp: failed to connect to "${name}": ${result.reason}`
        );
      }
    }
  }

  /** Connect with one retry and 2s backoff on failure */
  private async connectOne(name: string, config: McpServerConfig): Promise<void> {
    try {
      await this.connectOneBounded(name, config);
    } catch (firstErr) {
      if (this.verbose) {
        console.error(
          `[sportsclaw] mcp: "${name}" connect failed, retrying in ${McpManager.CONNECT_RETRY_DELAY_MS}ms: ${firstErr}`
        );
      }
      await new Promise((r) => setTimeout(r, McpManager.CONNECT_RETRY_DELAY_MS));
      await this.connectOneBounded(name, config);
    }
  }

  /** One connect attempt, abandoned (and its client closed) after the connect timeout. */
  private async connectOneBounded(name: string, config: McpServerConfig): Promise<void> {
    const timeoutMs = mcpConnectTimeoutMs(config);
    let client: Client | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const attempt = this.connectOneAttempt(name, config, (c) => { client = c; });
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`MCP_CONNECT_TIMEOUT after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      await Promise.race([attempt, deadline]);
    } catch (err) {
      if (timedOut) {
        // The abandoned attempt may still settle later: it must not register a connection.
        attempt.then(() => { this.dropConnection(name, client); }, () => {});
        await client?.close().catch(() => {});
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private dropConnection(name: string, client: Client | undefined): void {
    const conn = this.connections.get(name);
    if (conn && conn.client === client) this.connections.delete(name);
    client?.close().catch(() => {});
  }

  private async connectOneAttempt(
    name: string,
    config: McpServerConfig,
    onClient: (client: Client) => void = () => {},
  ): Promise<void> {
    const url = new URL(config.url);
    const headers: Record<string, string> = {
      ...(config.headers ?? {}),
      ...(this.userId ? { "X-SportsClaw-User": this.userId } : {}),
    };

    // Detect transport from URL path: /sse or /mcp/sse → SSE, otherwise try HTTP first
    const isSseEndpoint = /\/sse\b/i.test(url.pathname);
    let client: Client;

    if (isSseEndpoint) {
      // Skip StreamableHTTP entirely for known SSE endpoints
      client = new Client({ name: `sportsclaw-${name}`, version: "1.0.0" });
      onClient(client);
      const sseTransport = new SSEClientTransport(url, {
        requestInit: { headers },
        eventSourceInit: {
          fetch: (input: string | URL | Request, init?: RequestInit) =>
            fetch(input, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } }),
        },
      });
      await client.connect(sseTransport);
      if (this.verbose) {
        console.error(`[sportsclaw] mcp: "${name}" connected via SSE`);
      }
    } else {
      // Try StreamableHTTP with a tight timeout, fall back to SSE
      let connected = false;
      client = new Client({ name: `sportsclaw-${name}`, version: "1.0.0" });
      onClient(client);
      try {
        const transport = new StreamableHTTPClientTransport(url, {
          requestInit: { headers, signal: AbortSignal.timeout(5_000) },
        });
        await client.connect(transport);
        connected = true;
        if (this.verbose) {
          console.error(`[sportsclaw] mcp: "${name}" connected via StreamableHTTP`);
        }
      } catch {
        // Fall back to SSE — need a fresh client after failed connect
        client = new Client({ name: `sportsclaw-${name}`, version: "1.0.0" });
        onClient(client);
      }

      if (!connected) {
        const sseTransport = new SSEClientTransport(url, {
          requestInit: { headers },
          eventSourceInit: {
            fetch: (input: string | URL | Request, init?: RequestInit) =>
              fetch(input, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } }),
          },
        });
        await client.connect(sseTransport);
        if (this.verbose) {
          console.error(`[sportsclaw] mcp: "${name}" connected via SSE`);
        }
      }
    }

    this.connections.set(name, { client, serverName: name, failures: 0, lastFailureAt: 0 });

    // Check tool discovery cache
    const cached = this.forceRefresh ? null : this.loadToolCache(name, config);
    let tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;

    if (cached) {
      tools = cached.tools;
      if (this.verbose) {
        console.error(
          `[sportsclaw] mcp: "${name}" loaded ${tools.length} tool(s) from cache`
        );
      }
      // Restore cached pod capabilities
      if (cached.capabilities) {
        this.podCaps.set(name, cached.capabilities);
      }
    } else {
      // Discover tools from server
      const { tools: allTools } = await client.listTools();
      const allowSet = config.tools?.length
        ? new Set(config.tools.map((t) => t.trim()))
        : null;
      tools = allowSet
        ? allTools.filter((t) => allowSet.has(t.name))
        : allTools;
      if (this.verbose) {
        const filtered = allowSet ? ` (filtered from ${allTools.length})` : "";
        console.error(
          `[sportsclaw] mcp: "${name}" has ${tools.length} tool(s)${filtered}: ${tools.map((t) => t.name).join(", ")}`
        );
      }
    }

    for (const tool of tools) {
      const prefixedName = `mcp__${name}__${tool.name}`;
      const spec: ToolSpec = {
        name: prefixedName,
        description: (tool.description ?? `MCP tool: ${tool.name} (${name})`) as string,
        input_schema: (tool.inputSchema as ToolSpec["input_schema"]) ?? {
          type: "object",
          properties: {},
        },
      };
      this.toolSpecs.push(spec);
      this.routeMap.set(prefixedName, { serverName: name, toolName: tool.name });
    }

    // Discover pod capabilities (workflows, agents, connectors)
    if (!cached) {
      await this.discoverCapabilities(name);
      // Save to cache (tools + capabilities)
      this.saveToolCache(name, config, tools);
    }
  }

  // -------------------------------------------------------------------------
  // Tool access
  // -------------------------------------------------------------------------

  /** True for servers whose tools must never reach the model. */
  private isPrivateServer(serverName: string): boolean {
    return isInternalOnly(this.configs[serverName]);
  }

  /** Get model-facing MCP tool specs (already prefixed with mcp__<server>__) */
  getToolSpecs(): ToolSpec[] {
    return this.toolSpecs.filter((spec) => {
      const route = this.routeMap.get(spec.name);
      return !!route && !this.isPrivateServer(route.serverName);
    });
  }

  /** Get the model-facing MCP route map for injection into ToolRegistry */
  getRouteMap(): Map<string, { serverName: string; toolName: string }> {
    return new Map(
      [...this.routeMap].filter(([, route]) => !this.isPrivateServer(route.serverName))
    );
  }

  /** Get server name → description map for system prompt context */
  getServerDescriptions(): Map<string, string> {
    const result = new Map<string, string>();
    for (const [name, config] of Object.entries(this.configs)) {
      if (config.description && !isInternalOnly(config)) {
        result.set(name, config.description);
      }
    }
    return result;
  }

  /** Get discovered pod capabilities for all model-facing connected servers */
  getPodCapabilities(): Map<string, PodCapabilities> {
    return new Map([...this.podCaps].filter(([server]) => !this.isPrivateServer(server)));
  }

  // -------------------------------------------------------------------------
  // Pod capability discovery
  // -------------------------------------------------------------------------

  /** Discover installed workflows, agents, and connectors on a pod. Non-fatal. */
  private async discoverCapabilities(serverName: string): Promise<void> {
    // Only attempt if the server has the standard discovery tools
    const hasSearch = (toolName: string) =>
      this.routeMap.has(`mcp__${serverName}__${toolName}`);
    const workflowSearch = hasSearch("search_workflow") ? "search_workflow" : "search_workflows";

    if (!hasSearch(workflowSearch) && !hasSearch("search_agents") && !hasSearch("connector_search")) {
      return; // Not a Machina pod — skip discovery
    }

    try {
      // Fetch a full page so detection (e.g. of the loop-runner agent) doesn't
      // miss entries beyond the API's small default page size.
      const args = { page_size: 100 };
      // Trusted internal discovery: callToolDirect also works for internal-only pods.
      const [wfResult, agResult, cnResult] = await Promise.allSettled([
        hasSearch(workflowSearch)
          ? this.callToolDirect(serverName, workflowSearch, args)
          : Promise.resolve(null),
        hasSearch("search_agents")
          ? this.callToolDirect(serverName, "search_agents", args)
          : Promise.resolve(null),
        hasSearch("connector_search")
          ? this.callToolDirect(serverName, "connector_search", args)
          : Promise.resolve(null),
      ]);

      const caps: PodCapabilities = {
        workflows: this.extractEntityNames(wfResult),
        agents: this.extractEntityNames(agResult),
        connectors: this.extractEntityNames(cnResult),
        discoveredAt: Date.now(),
      };

      this.podCaps.set(serverName, caps);

      if (this.verbose) {
        console.error(
          `[sportsclaw] mcp: "${serverName}" pod inventory: ` +
            `${caps.workflows.length} workflows, ${caps.agents.length} agents, ${caps.connectors.length} connectors`
        );
      }
    } catch {
      // Non-fatal — discovery failure shouldn't block engine startup
    }
  }

  private extractEntityNames(
    result: PromiseSettledResult<{ content: string; isError: boolean; errorCode?: McpErrorCode } | null>
  ): Array<{ name: string; description?: string }> {
    if (result.status !== "fulfilled" || !result.value || result.value.isError) return [];
    return parseEntityList(result.value.content);
  }

  // -------------------------------------------------------------------------
  // Tool discovery cache
  // -------------------------------------------------------------------------

  private loadToolCache(serverName: string, config: McpServerConfig): ToolCacheEntry | null {
    try {
      const cachePath = join(TOOL_CACHE_DIR, `${serverName}.json`);
      if (!existsSync(cachePath)) return null;

      const raw = readFileSync(cachePath, "utf-8");
      const cached = JSON.parse(raw) as ToolCacheEntry;

      if (Date.now() - cached.cachedAt > TOOL_CACHE_TTL_MS) return null;
      if (cached.configHash !== configHash(config)) return null;

      return cached;
    } catch {
      return null;
    }
  }

  private saveToolCache(
    serverName: string,
    config: McpServerConfig,
    tools: Array<{ name: string; description?: string; inputSchema?: unknown }>
  ): void {
    try {
      mkdirSync(TOOL_CACHE_DIR, { recursive: true });
      const entry: ToolCacheEntry = {
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        capabilities: this.podCaps.get(serverName),
        cachedAt: Date.now(),
        configHash: configHash(config),
      };
      writeFileSync(join(TOOL_CACHE_DIR, `${serverName}.json`), JSON.stringify(entry), "utf-8");
    } catch {
      // Non-fatal — caching is an optimization
    }
  }

  private static unknownTool(name: string): { content: string; isError: boolean; errorCode: McpErrorCode } {
    return {
      content: JSON.stringify({ error: `Unknown MCP tool: ${name}` }),
      isError: true,
      errorCode: "not_found",
    };
  }

  /**
   * Model-facing dispatch by prefixed name. Tools of internal-only servers are
   * refused here — indistinguishable from an unknown tool — before the SDK.
   */
  async callTool(
    prefixedName: string,
    args: Record<string, unknown>
  ): Promise<{ content: string; isError: boolean; errorCode?: McpErrorCode }> {
    const route = this.routeMap.get(prefixedName);
    if (!route || this.isPrivateServer(route.serverName)) {
      return McpManager.unknownTool(prefixedName);
    }
    return this.invoke(route, args);
  }

  /**
   * Trusted in-process call by server name and raw tool name (no mcp__ prefix).
   * Used by PodMemoryStorage, the decision ledger and pod discovery; reaches
   * internal-only servers. Never expose this to the model.
   */
  async callToolDirect(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ content: string; isError: boolean; errorCode?: McpErrorCode }> {
    const prefixedName = `mcp__${serverName}__${toolName}`;
    const route = this.routeMap.get(prefixedName);
    // Exact match guards against `__` in names resolving to another server's route.
    if (!route || route.serverName !== serverName || route.toolName !== toolName) {
      return McpManager.unknownTool(prefixedName);
    }
    return this.invoke(route, args);
  }

  /** Shared invocation: connection, circuit breaker, timeout, content parsing. */
  private async invoke(
    route: { serverName: string; toolName: string },
    args: Record<string, unknown>
  ): Promise<{ content: string; isError: boolean; errorCode?: McpErrorCode }> {
    const connection = this.connections.get(route.serverName);
    if (!connection) {
      return {
        content: JSON.stringify({
          error: `MCP server "${route.serverName}" is not connected`,
          error_code: "connection_failed",
          hint: "The MCP server was not reachable during startup. It may be down or misconfigured.",
        }),
        isError: true,
        errorCode: "connection_failed",
      };
    }

    // Circuit breaker: fast-fail if too many consecutive failures
    if (connection.failures >= McpManager.CIRCUIT_BREAKER_THRESHOLD) {
      const elapsed = Date.now() - connection.lastFailureAt;
      if (elapsed < McpManager.CIRCUIT_BREAKER_COOLDOWN_MS) {
        return {
          content: JSON.stringify({
            error: `MCP server "${route.serverName}" is temporarily unavailable (${connection.failures} consecutive failures). Will retry after cooldown.`,
            error_code: "circuit_open",
            hint: "This server has failed multiple times in a row. Use alternative tools or try again later.",
          }),
          isError: true,
          errorCode: "circuit_open",
        };
      }
      // Cooldown expired — half-open: reconnect before probe call
      if (this.verbose) {
        console.error(`[sportsclaw] mcp: "${route.serverName}" circuit half-open, attempting reconnect`);
      }
      try {
        try { await connection.client.close(); } catch { /* stale connection, ignore */ }
        const cfg = this.configs[route.serverName];
        if (cfg) await this.connectOne(route.serverName, cfg);
        connection.failures = 0;
      } catch {
        // Reconnect failed — stay open, reset cooldown
        connection.lastFailureAt = Date.now();
        return {
          content: JSON.stringify({
            error: `MCP server "${route.serverName}" reconnection failed after circuit breaker cooldown`,
            error_code: "connection_failed",
            hint: "The server may still be down. Will retry after another cooldown period.",
          }),
          isError: true,
          errorCode: "connection_failed",
        };
      }
    }

    const serverConfig = this.configs[route.serverName];
    const timeoutMs = serverConfig?.timeoutMs ?? McpManager.DEFAULT_CALL_TIMEOUT_MS;

    // Inject user context into tool args for per-user scoping
    const enrichedArgs = {
      ...args,
      ...(!args?._context && this.userId ? { _context: { user_id: this.userId } } : {}),
    };

    try {
      const result = await Promise.race([
        connection.client.callTool({ name: route.toolName, arguments: enrichedArgs }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("MCP_TIMEOUT")), timeoutMs)
        ),
      ]);

      // Success — reset circuit breaker
      connection.failures = 0;

      // MCP tool results are an array of content blocks
      const contentBlocks = result.content as Array<{
        type: string;
        text?: string;
      }>;
      const text = contentBlocks
        .filter((c) => c.type === "text" && c.text)
        .map((c) => c.text!)
        .join("\n");

      return {
        content: text || JSON.stringify(result.content),
        isError: result.isError === true,
      };
    } catch (err) {
      // Increment circuit breaker
      connection.failures++;
      connection.lastFailureAt = Date.now();

      const message = err instanceof Error ? err.message : String(err);
      const errorCode = McpManager.classifyError(message);

      return {
        content: JSON.stringify({
          error: `MCP tool call failed: ${message}`,
          error_code: errorCode,
          hint: McpManager.errorHint(errorCode),
        }),
        isError: true,
        errorCode,
      };
    }
  }

  /**
   * Find the first connected Machina MCP server (has document CRUD tools).
   * Returns undefined if no Machina pod is connected.
   */
  getMachinaServerName(): string | undefined {
    for (const [serverName] of this.connections) {
      const has = (tool: string) => this.routeMap.has(`mcp__${serverName}__${tool}`);
      if (has("search_documents") && has("create_document") && has("update_document")) {
        return serverName;
      }
    }
    return undefined;
  }

  /**
   * Find a connected Machina pod that exposes the durable agentic loop
   * (the `loop-runner` agent, discovered in the pod inventory). Returns
   * undefined if no such pod is connected.
   */
  getMachinaLoopServer(): string | undefined {
    // findLoopServer is pure over discovered capabilities; podCaps can outlive a
    // connection, so additionally require a LIVE connection that actually exposes
    // the two tools machina_loop calls. Otherwise the tool would be advertised for
    // a dropped/route-filtered pod and every call would fail opaquely.
    // Internal-only pods are excluded so machina_loop cannot become a bypass.
    for (const [server, caps] of this.podCaps) {
      if (this.isPrivateServer(server)) continue;
      if (!caps.agents.some((a) => a.name === LOOP_RUNNER_AGENT)) continue;
      if (!this.connections.has(server)) continue;
      const has = (tool: string) => this.routeMap.has(`mcp__${server}__${tool}`);
      if (has("execute_agent") && has("search_documents")) return server;
    }
    return undefined;
  }

  /** Disconnect all MCP clients */
  async disconnectAll(): Promise<void> {
    for (const [name, conn] of this.connections) {
      try {
        await conn.client.close();
        if (this.verbose) {
          console.error(`[sportsclaw] mcp: disconnected "${name}"`);
        }
      } catch {
        // best-effort
      }
    }
    this.connections.clear();
  }

  // -------------------------------------------------------------------------
  // Error classification
  // -------------------------------------------------------------------------

  private static classifyError(message: string): McpErrorCode {
    const msg = message.toLowerCase();
    if (msg === "mcp_timeout" || msg.includes("timeout") || msg.includes("aborted")) return "timeout";
    if (msg.includes("401") || msg.includes("403") || msg.includes("unauthorized") || msg.includes("forbidden")) return "auth_failed";
    if (msg.includes("404") || msg.includes("not found")) return "not_found";
    if (msg.includes("429") || msg.includes("rate limit") || msg.includes("too many requests")) return "rate_limited";
    if (/\b5\d{2}\b/.test(msg) || msg.includes("internal server error")) return "server_error";
    if (msg.includes("econnrefused") || msg.includes("enotfound") || msg.includes("fetch failed") || msg.includes("network")) return "connection_failed";
    return "unknown";
  }

  private static errorHint(code: McpErrorCode): string {
    switch (code) {
      case "timeout": return "The MCP server did not respond in time. Try a simpler query or check if the server is overloaded.";
      case "auth_failed": return "Authentication failed. Do not retry — the API token may be invalid or expired.";
      case "rate_limited": return "The server is rate-limiting requests. Wait briefly before retrying.";
      case "server_error": return "The MCP server returned an internal error. Try again shortly.";
      case "connection_failed": return "Cannot reach the MCP server. It may be down or restarting.";
      case "not_found": return "The requested resource was not found on the MCP server.";
      case "circuit_open": return "This server has failed repeatedly. Use alternative tools or try again later.";
      default: return "An unexpected error occurred with the MCP server.";
    }
  }
}
