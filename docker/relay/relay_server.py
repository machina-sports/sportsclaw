from __future__ import annotations

"""
sportsclaw-relay — HTTP bridge for headless SportsClaw execution.

Exposes the SportsClaw engine over HTTP so any client (web app, mobile,
Discord bot, Slack integration) can send sports queries and receive
structured responses.

The engine emits NDJSON events on stdout when piped (non-TTY):
    {"type": "start", ...}
    {"type": "progress", ...}    (tool_start, tool_finish, phase, synthesizing)
    {"type": "result", "text": "..."}
    {"type": "error", "error": "..."}

This relay forwards those events directly to the HTTP client.

Endpoints:
    GET  /health           → {"status": "ok", "service": "sportsclaw-relay"}
    GET  /api/skills       → List installed sport schemas
    POST /api/query        → Streaming NDJSON response (real-time progress)
    POST /api/query/sync   → Buffered JSON response (waits for result)
    GET  /api/agents       → List native agents
    POST /api/agents       → Create a native agent
    GET  /api/agents/{id}  → Get a native agent
    PATCH /api/agents/{id} → Update or inactivate a native agent
    POST /api/agents/delegate → One-hop query delegated to another native agent
    POST /api/decide       → Typed decision passthrough (no engine, opt-in)
    POST /api/watch-intent → Typed watch-intent interpretation (no engine, opt-in)
    POST /api/highlights/jobs                     → Create a typed highlights job
    GET  /api/highlights/jobs/{job_id}            → Job status
    POST /api/highlights/jobs/{job_id}/cancel     → Cancel a job (terminal state)
    GET  /api/highlights/jobs/{job_id}/artifacts  → Manifest + clip paths (no base64)

Query body:
    {
        "prompt": "Who won the Super Bowl?",
        "user_id": "discord-12345",        // optional, enables memory
        "provider": "anthropic",           // optional, override provider
        "model": "claude-sonnet-4-5-...",  // optional, override model
        "agent_id": "analyst",             // optional, exact native agent
        "verbose": false,                  // optional, enable debug output
        "session_id": "opaque-id",         // optional, 1-128 printable chars
        "history_mode": "caller",          // optional, caller | engine
        "history": [{"role": "user", "content": "..."}],  // caller mode, /api/query/sync only
        "tools": "none",                   // optional, offer the model no tools for this run
        "max_turns": 3                     // optional, 1 to RELAY_MAX_QUERY_TURNS model steps
    }
"""

import asyncio
import json
import os
import re
import secrets
import time
from functools import wraps
from pathlib import Path

from aiohttp import web

from skills_catalog import parse_catalog
from query_runtime import buffered, process, MAX_OUTPUT_BYTES
from decision_api import (
    DECISION_ROUTE,
    data_policy as decision_data_policy,
    decision_enabled,
    register_decision_routes,
)
from watch_intent_api import register_watch_intent_routes
from artifact_contract import (
    TURN_CONTRACT as ARTIFACT_TURN_CONTRACT,
    artifacts_enabled,
    parse_artifact_turn_input,
    parse_artifact_turn_result,
)
from market_contract import (
    COMBO_CARD_CONTRACT,
    MARKET_TURN_CONTRACT,
    market_cards_enabled,
    parse_market_turn_input,
    parse_market_turn_result,
)
from stat_contract import (
    STAT_TURN_CONTRACT,
    parse_stat_turn_input,
    parse_stat_turn_result,
    stat_cards_enabled,
)
from slip_contract import (
    TURN_CONTRACT as SLIP_TURN_CONTRACT,
    parse_slip_turn_input,
    parse_slip_turn_result,
    slip_enabled,
)
from highlights_jobs import (
    DEFAULT_JOB_TTL_SEC,
    DEFAULT_MAX_JOB_OUTPUT_BYTES,
    DEFAULT_MAX_STORAGE_BYTES,
    HighlightsJobManager,
    JobError,
)


PORT = int(os.environ.get("RELAY_PORT", 8080))
SPORTSCLAW_BIN = os.environ.get("SPORTSCLAW_BIN", "node")
SPORTSCLAW_ENTRY = os.environ.get("SPORTSCLAW_ENTRY", "/app/dist/index.js")
DEFAULT_TIMEOUT = int(os.environ.get("RELAY_TIMEOUT", 180))
MAX_QUERY_TIMEOUT = int(os.environ.get("RELAY_MAX_QUERY_TIMEOUT", 300))
MAX_QUERY_CONCURRENCY = int(os.environ.get("RELAY_MAX_QUERY_CONCURRENCY", 4))
# Past the concurrency limit a query waits its turn (first come, first served) instead of
# being refused at once: up to RELAY_QUERY_QUEUE_MAX waiting, each for at most
# RELAY_QUERY_QUEUE_SECONDS. 0 for either restores the immediate 429.
QUERY_QUEUE_MAX = int(os.environ.get("RELAY_QUERY_QUEUE_MAX", 16))
QUERY_QUEUE_SECONDS = float(os.environ.get("RELAY_QUERY_QUEUE_SECONDS", 45))
QUERY_QUEUE_POLL_SECONDS = 0.05
# Mirrors DEFAULT_CONFIG.maxTurns in src/types.ts: a caller can lower the step
# limit, never raise it past the engine's own.
ENGINE_MAX_TURNS = 25
MAX_QUERY_TURNS = int(os.environ.get("RELAY_MAX_QUERY_TURNS", ENGINE_MAX_TURNS))
MAX_PROMPT_CHARS = 20000
# Mirrors src/caller-history.ts.
MAX_HISTORY_ENTRIES = 40
MAX_HISTORY_CHARS = 12000
MAX_SESSION_ID_CHARS = 128
HISTORY_CONTRACT = "structured-v1"
if (not 1 <= DEFAULT_TIMEOUT <= MAX_QUERY_TIMEOUT or MAX_QUERY_CONCURRENCY < 1
        or not 1 <= MAX_QUERY_TURNS <= ENGINE_MAX_TURNS):
    raise ValueError("invalid relay query limits")
AGENT_ID_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
AGENTS_AUTH_HEADER = "X-Auth-Token"


def log(msg: str) -> None:
    print(f"[sportsclaw-relay] {msg}", flush=True)


# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------

async def health(request: web.Request) -> web.Response:
    """Lightweight liveness probe — no subprocess, instant response."""
    return web.json_response({
        "status": "ok",
        "service": "sportsclaw-relay",
    })


# ---------------------------------------------------------------------------
# List installed skills
# ---------------------------------------------------------------------------

async def list_skills(request: web.Request) -> web.Response:
    """
    Return the installed catalog as a flat list of schema/module names.

    Reads the CLI's structured `list --json` output. Human output is categorized
    prose, so the old line scrape matched nothing and reported a successful empty
    catalog; a nonzero exit or an unparseable payload is now an error instead.
    """
    try:
        stdout, _stderr, returncode = await buffered(
            [SPORTSCLAW_BIN, SPORTSCLAW_ENTRY, "list", "--json"], _build_env(), 10)
        skills = parse_catalog(stdout.decode(), returncode)
        return web.json_response({"status": True, "skills": skills})
    except Exception as e:
        # Only the parser's own message is surfaced — child stderr is never
        # forwarded to the client.
        log(f"skills: {e}")
        return web.json_response(
            {"status": False, "error": str(e)}, status=500
        )


# ---------------------------------------------------------------------------
# Native agents
# ---------------------------------------------------------------------------

class AgentApiError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _agents_auth_error(request: web.Request) -> web.Response | None:
    expected = os.environ.get("AGENTS_API_TOKEN", "")
    if not expected:
        return web.json_response(
            {"status": False, "error": "relay API is unavailable — no API token is configured"},
            status=503,
        )
    supplied = request.headers.get(AGENTS_AUTH_HEADER, "")
    if not supplied or not secrets.compare_digest(
        supplied.encode("utf-8"), expected.encode("utf-8")
    ):
        return web.json_response(
            {"status": False, "error": f"invalid or missing {AGENTS_AUTH_HEADER}"},
            status=401,
        )
    return None


def _query_agent_auth_error(
    request: web.Request, body: dict
) -> web.Response | None:
    """Every query uses the same trusted caller boundary, including auto-routing."""
    return _agents_auth_error(request)


def _validate_session_id(value: object) -> None:
    """Opaque caller session id; mirrors validateSessionId in src/caller-history.ts."""
    if (not isinstance(value, str) or not value or len(value) > MAX_SESSION_ID_CHARS
            or value != value.strip() or value.startswith("-")
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)):
        raise ValueError(f"session_id must be 1-{MAX_SESSION_ID_CHARS} printable characters")


def _validate_history(history: object) -> None:
    """Caller-owned prior turns; mirrors validateCallerHistory in src/caller-history.ts."""
    if not isinstance(history, list) or len(history) > MAX_HISTORY_ENTRIES:
        raise ValueError(f"history must be a list of at most {MAX_HISTORY_ENTRIES} entries")
    total = 0
    for entry in history:
        if (not isinstance(entry, dict) or set(entry) != {"role", "content"}
                or entry["role"] not in ("user", "assistant")
                or not isinstance(entry["content"], str) or not entry["content"].strip()):
            raise ValueError("history entries must be exactly {role: user|assistant, content: nonempty string}")
        total += len(entry["content"])
    if total > MAX_HISTORY_CHARS:
        raise ValueError(f"history content must total at most {MAX_HISTORY_CHARS} characters")


_TIME_ZONE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$")


def _validate_time_zone(value: object) -> str:
    """An IANA zone the engine (Node Intl) and the Python skills (ZoneInfo) both load."""
    from zoneinfo import ZoneInfo

    if not isinstance(value, str) or not _TIME_ZONE_RE.match(value):
        raise ValueError("time_zone must be an IANA zone such as America/New_York")
    try:
        ZoneInfo(value)
    except Exception:
        raise ValueError("time_zone must be an IANA zone such as America/New_York") from None
    return value


def query_guard(handler):
    @wraps(handler)
    async def guarded(request):
        denied = _agents_auth_error(request)
        if denied is not None:
            return denied
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("request body must be an object")
            prompt = body.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT_CHARS:
                raise ValueError(f"prompt must contain 1-{MAX_PROMPT_CHARS} characters")
            timeout = body.get("timeout", DEFAULT_TIMEOUT)
            if isinstance(timeout, bool) or not isinstance(timeout, int) or not 1 <= timeout <= MAX_QUERY_TIMEOUT:
                raise ValueError(f"timeout must be an integer between 1 and {MAX_QUERY_TIMEOUT}")
            if body.get("history_mode", "engine") not in ("caller", "engine"):
                raise ValueError("history_mode must be caller or engine")
            if "session_id" in body:
                _validate_session_id(body["session_id"])
            if "history" in body:
                if body.get("history_mode") != "caller":
                    raise ValueError("history requires history_mode caller")
                _validate_history(body["history"])
            for key in ("user_id", "provider", "model", "system_prompt", "format", "api_key"):
                if key in body and (not isinstance(body[key], str) or len(body[key]) > MAX_PROMPT_CHARS):
                    raise ValueError(f"invalid {key}")
            if "tools" in body:
                if body["tools"] != "none":
                    raise ValueError('tools must be "none"')
                # Slips, artifacts and market cards need their output tools.
                if any(key in body for key in ("slip", "artifact", "market", "stat")):
                    raise ValueError('tools "none" cannot be combined with slip, artifact, market or stat')
            if "time_zone" in body:
                _validate_time_zone(body["time_zone"])
            if "max_turns" in body:
                turns = body["max_turns"]
                if isinstance(turns, bool) or not isinstance(turns, int) or not 1 <= turns <= MAX_QUERY_TURNS:
                    raise ValueError(f"max_turns must be an integer between 1 and {MAX_QUERY_TURNS}")
            if "slip" in body:
                # Opt-in slip-turn-v1 rides with caller history only; refused before any spawn.
                if body.get("history_mode") != "caller" or "history" not in body:
                    raise ValueError("slip requires history_mode caller with history")
                if parse_slip_turn_input(body["slip"]) is None:
                    raise ValueError("invalid slip")
            if "artifact" in body:
                # Opt-in artifact-turn-v1: caller history only, so artifact HTML never enters engine sessions.
                if body.get("history_mode") != "caller" or "history" not in body:
                    raise ValueError("artifact requires history_mode caller with history")
                if parse_artifact_turn_input(body["artifact"]) is None:
                    raise ValueError("invalid artifact")
            if "market" in body:
                # Opt-in market-turn-v1: caller history only, independent of slip and artifact.
                if body.get("history_mode") != "caller" or "history" not in body:
                    raise ValueError("market requires history_mode caller with history")
                if parse_market_turn_input(body["market"]) is None:
                    raise ValueError("invalid market")
            if "stat" in body:
                # Opt-in stat-turn-v1: caller history only, independent of the others.
                if body.get("history_mode") != "caller" or "history" not in body:
                    raise ValueError("stat requires history_mode caller with history")
                if parse_stat_turn_input(body["stat"]) is None:
                    raise ValueError("invalid stat")
            if "progress" in body and _progress_contract(body) is None:
                # Opt-in run-progress-v1/v2: the sync route answers as NDJSON progress, then its usual body.
                # v2 adds the answer text as the model writes it.
                raise ValueError("invalid progress")
            if "steps" in body and body["steps"] != {"contract": RUN_STEPS_CONTRACT}:
                # Opt-in run-steps-v1: the relay lists the run's finished tool calls itself.
                raise ValueError("invalid steps")
        except (ValueError, TypeError) as error:
            return web.json_response({"status": False, "error": str(error)}, status=400)
        # Server environment only: a request body can never enable slips, artifacts or market cards.
        if "slip" in body and not slip_enabled():
            return web.json_response({"status": False, "error": "slip contract unavailable"}, status=503)
        if "artifact" in body and not artifacts_enabled():
            return web.json_response({"status": False, "error": "artifact contract unavailable"}, status=503)
        if "market" in body and not market_cards_enabled():
            return web.json_response({"status": False, "error": "market contract unavailable"}, status=503)
        if "stat" in body and not stat_cards_enabled():
            return web.json_response({"status": False, "error": "stat contract unavailable"}, status=503)
        app = request.app
        if not await _admit_query(app):
            return web.json_response({"status": False, "error": "query capacity exhausted"}, status=429)
        try:
            return await handler(request)
        finally:
            app["active_queries"] -= 1
    return guarded


async def _admit_query(app: web.Application) -> bool:
    """Takes a query slot, waiting in line when all are busy. False when the line is full or the
    wait runs out. No await between inspection and increment: admission is atomic on the event loop.
    """
    waiting: list = app.setdefault("query_waiters", [])

    def take() -> bool:
        if app.get("active_queries", 0) >= MAX_QUERY_CONCURRENCY:
            return False
        app["active_queries"] = app.get("active_queries", 0) + 1
        return True

    if not waiting and take():
        return True
    if len(waiting) >= QUERY_QUEUE_MAX or QUERY_QUEUE_SECONDS <= 0:
        return False
    ticket = object()
    waiting.append(ticket)
    started = time.monotonic()
    log(f"query: queued waiting={len(waiting)} active={app.get('active_queries', 0)}")
    try:
        while True:
            if waiting[0] is ticket and take():
                log(f"query: admitted after queue_ms={int((time.monotonic() - started) * 1000)}")
                return True
            if time.monotonic() - started >= QUERY_QUEUE_SECONDS:
                log(f"query: queue wait ran out queue_ms={int((time.monotonic() - started) * 1000)}")
                return False
            # Slots are also taken and freed by the decision routes, which share the count.
            await asyncio.sleep(QUERY_QUEUE_POLL_SECONDS)
    finally:
        waiting.remove(ticket)


async def capabilities(request):
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        stdout, _, code = await buffered(
            [SPORTSCLAW_BIN, SPORTSCLAW_ENTRY, "list", "--json"], _build_env(), 10)
        skills = parse_catalog(stdout.decode(), code)
        package = json.loads((Path(SPORTSCLAW_ENTRY).resolve().parent.parent / "package.json").read_text())
        configs = json.loads(os.environ.get("SPORTSCLAW_MCP_SERVERS", "{}"))
        mcp = [{"server": name, "allowed_tools": config.get("tools") or None,
                "policy": "allowlist" if config.get("tools") else "all_discovered"}
               for name, config in configs.items()]
        return web.json_response({
            "protocol_version": "1.0", "engine_version": package["version"],
            "build_revision": os.environ.get("SPORTSCLAW_BUILD_REVISION"),
            "skills": skills, "mcp_servers": mcp,
            "history_modes": ["engine", "caller"],
            "history_contract": HISTORY_CONTRACT,
            "structured_history": True,
            "session_id": True,
            "query": {"default_timeout_seconds": DEFAULT_TIMEOUT,
                      "max_timeout_seconds": MAX_QUERY_TIMEOUT,
                      "max_concurrency": MAX_QUERY_CONCURRENCY,
                      "max_prompt_characters": MAX_PROMPT_CHARS,
                      "max_output_bytes": MAX_OUTPUT_BYTES,
                      "max_history_entries": MAX_HISTORY_ENTRIES,
                      "max_history_characters": MAX_HISTORY_CHARS,
                      "max_session_id_characters": MAX_SESSION_ID_CHARS,
                      # Optional per-run limits; omitting them keeps the default run.
                      "tools": ["none"],
                      "max_turns": MAX_QUERY_TURNS,
                      # Optional IANA zone for the run's local date and "today".
                      "time_zone": True},
            # Readiness only: the decision credential itself is never disclosed.
            "decision": {"protocol_version": "1.0", "path": DECISION_ROUTE,
                         "data_policy": decision_data_policy(),
                         "enabled": decision_enabled()},
            # Advertised only when this server's gates permit slips; every
            # response is still acknowledged per request by its input hash.
            **({"slip_contract": SLIP_TURN_CONTRACT} if slip_enabled() else {}),
            **({"artifact_contract": ARTIFACT_TURN_CONTRACT} if artifacts_enabled() else {}),
            **({"market_contract": MARKET_TURN_CONTRACT} if market_cards_enabled() else {}),
            # A market input may add `combo` only on a relay that lists it here.
            **({"combo_contract": COMBO_CARD_CONTRACT} if market_cards_enabled() else {}),
            **({"stat_contract": STAT_TURN_CONTRACT} if stat_cards_enabled() else {}),
            "steps_contract": RUN_STEPS_CONTRACT,
            # The oldest contract stays here for callers that read one value; the list has every version.
            "progress_contract": RUN_PROGRESS_CONTRACT,
            "progress_contracts": list(RUN_PROGRESS_CONTRACTS),
        })
    except Exception:
        return web.json_response({"status": False, "error": "capability discovery unavailable"}, status=503)


def _validate_agent_id(agent_id: object) -> str:
    if (not isinstance(agent_id, str) or not agent_id
            or len(agent_id) > 64 or not AGENT_ID_PATTERN.fullmatch(agent_id)):
        raise AgentApiError(
            "invalid agent_id: expected a lowercase slug using letters, numbers, and single hyphens"
        )
    return agent_id


def _validate_agent_payload(body: object, *, create: bool) -> dict:
    if not isinstance(body, dict):
        raise AgentApiError("request body must be a JSON object")
    allowed = {"id", "name", "title", "body", "skills", "tags"} if create else {
        "name", "title", "body", "skills", "tags", "active"
    }
    unknown = set(body) - allowed
    if unknown:
        raise AgentApiError(f"unsupported agent fields: {', '.join(sorted(unknown))}")
    if create:
        _validate_agent_id(body.get("id"))
        for required in ("name", "body"):
            if required not in body:
                raise AgentApiError(f"{required} is required")
    if "name" in body:
        name = body["name"]
        if (not isinstance(name, str) or not name or len(name) > 80
                or name != name.strip() or any(ord(ch) < 32 for ch in name)):
            raise AgentApiError("invalid agent name")
    if "title" in body:
        title = body["title"]
        if (not isinstance(title, str) or len(title) > 120
                or title != title.strip()
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in title)):
            raise AgentApiError("invalid agent title")
    if "body" in body:
        text = body["body"]
        if (not isinstance(text, str) or not text.strip()
                or len(text) > 100_000 or "\0" in text):
            raise AgentApiError("invalid agent body")
    for field in ("skills", "tags"):
        if field not in body:
            continue
        values = body[field]
        if not isinstance(values, list) or len(values) > 64:
            raise AgentApiError(f"invalid agent {field}")
        if any(not isinstance(value, str)
               or len(value) > 64
               or not AGENT_ID_PATTERN.fullmatch(value)
               for value in values):
            raise AgentApiError(f"invalid agent {field}")
        if len(values) != len(set(values)):
            raise AgentApiError(f"invalid agent {field}: duplicate values")
    if "active" in body and not isinstance(body["active"], bool):
        raise AgentApiError("invalid agent active status: expected a boolean")
    return body


async def _read_json_object(request: web.Request) -> dict:
    try:
        body = await request.json()
    except Exception as exc:
        raise AgentApiError("request body must be valid JSON") from exc
    if not isinstance(body, dict):
        raise AgentApiError("request body must be a JSON object")
    return body


async def _run_agent_cli(args: list[str], payload: dict | None = None):
    cmd = [SPORTSCLAW_BIN, SPORTSCLAW_ENTRY, "agents", *args, "--json"]
    stdin = json.dumps(payload).encode() if payload is not None else None
    try:
        stdout, stderr, returncode = await buffered(cmd, _build_env(), 10, stdin)
    except asyncio.TimeoutError as exc:
        raise AgentApiError("agent operation timed out", 504) from exc
    if returncode != 0:
        detail = stderr.decode().strip().splitlines()
        message = detail[-1] if detail else "agent operation failed"
        status = 404 if "not found" in message.lower() else 409 if "exists" in message.lower() else 400
        raise AgentApiError(message, status)
    try:
        result = json.loads(stdout.decode())
        return result["data"]
    except (json.JSONDecodeError, KeyError, TypeError) as exc:
        raise AgentApiError("agent operation returned an invalid response", 500) from exc


def _agent_error_response(error: Exception) -> web.Response:
    status = error.status if isinstance(error, AgentApiError) else 500
    message = str(error) if isinstance(error, AgentApiError) else "internal error"
    return web.json_response({"status": False, "error": message}, status=status)


async def agents_list(request: web.Request) -> web.Response:
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        agents = await _run_agent_cli(["list", "--all"])
        return web.json_response({"status": True, "agents": agents})
    except Exception as error:
        return _agent_error_response(error)


async def agents_get(request: web.Request) -> web.Response:
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        agent_id = _validate_agent_id(request.match_info.get("agent_id"))
        agent = await _run_agent_cli(["get", agent_id])
        return web.json_response({"status": True, "agent": agent})
    except Exception as error:
        return _agent_error_response(error)


async def agents_create(request: web.Request) -> web.Response:
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        body = _validate_agent_payload(await _read_json_object(request), create=True)
        agent = await _run_agent_cli(["create"], body)
        return web.json_response({"status": True, "agent": agent}, status=201)
    except Exception as error:
        return _agent_error_response(error)


async def agents_patch(request: web.Request) -> web.Response:
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        agent_id = _validate_agent_id(request.match_info.get("agent_id"))
        body = _validate_agent_payload(await _read_json_object(request), create=False)
        if "active" in body:
            if len(body) != 1 or body["active"] is not False:
                raise AgentApiError("active may only be set to false as a standalone inactivation")
            agent = await _run_agent_cli(["inactivate", agent_id])
        else:
            if not body:
                raise AgentApiError("at least one update field is required")
            agent = await _run_agent_cli(["update", agent_id], body)
        return web.json_response({"status": True, "agent": agent})
    except Exception as error:
        return _agent_error_response(error)


def _build_delegated_body(body: object) -> dict:
    if not isinstance(body, dict):
        raise AgentApiError("request body must be a JSON object")
    forbidden = {"system_prompt", "delegation_depth", "delegated", "source_chain"}
    if forbidden.intersection(body):
        raise AgentApiError("recursive delegation and delegated system_prompt are not allowed")
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise AgentApiError("prompt is required")
    source_id = _validate_agent_id(body.get("source_agent_id"))
    target_id = _validate_agent_id(body.get("agent_id"))
    if source_id == target_id:
        raise AgentApiError("self-delegation is not allowed")
    delegated = {"prompt": prompt, "agent_id": target_id, "_delegated": True}
    for key in ("user_id", "provider", "model", "verbose", "format", "timeout", "api_key", "history_mode", "time_zone"):
        if key in body:
            delegated[key] = body[key]
    return delegated


class _DelegatedRequest:
    def __init__(self, body: dict, headers, app=None):
        self._body = body
        self.headers = headers
        self.app = app if app is not None else {}

    async def json(self) -> dict:
        return self._body


async def agents_delegate(request: web.Request) -> web.Response:
    denied = _agents_auth_error(request)
    if denied is not None:
        return denied
    try:
        original = await _read_json_object(request)
        delegated = _build_delegated_body(original)
        source = await _run_agent_cli(["get", original["source_agent_id"]])
        target = await _run_agent_cli(["get", delegated["agent_id"]])
        if not source.get("active"):
            raise AgentApiError(f'Agent "{source["id"]}" is inactive', 403)
        if not target.get("active"):
            raise AgentApiError(f'Agent "{target["id"]}" is inactive', 403)
        return await query_sync(_DelegatedRequest(delegated, request.headers, request.app))
    except Exception as error:
        return _agent_error_response(error)


async def _require_active_query_agent(body: dict) -> None:
    if body.get("agent_id") is None:
        return
    agent_id = _validate_agent_id(body["agent_id"])
    agent = await _run_agent_cli(["get", agent_id])
    if not agent.get("active"):
        raise AgentApiError(f'Agent "{agent_id}" is inactive', 403)


# ---------------------------------------------------------------------------
# Query — streaming NDJSON (forwards engine events in real-time)
# ---------------------------------------------------------------------------

@query_guard
async def query_stream(request: web.Request) -> web.StreamResponse:
    """
    Execute a SportsClaw query and stream NDJSON events in real-time.

    The engine emits structured NDJSON on stdout (pipe mode). This handler
    forwards each event line directly to the HTTP client, giving consumers
    real-time visibility into routing, tool calls, and the final result.
    """
    body = await request.json()
    prompt = body.get("prompt")
    if not prompt:
        return web.json_response(
            {"status": False, "error": "prompt is required"}, status=400
        )
    if "slip" in body:
        # A slip needs a verified per-response acknowledgement; streams have none.
        return web.json_response(
            {"status": False, "error": "slip is only supported on /api/query/sync"}, status=400)
    if "artifact" in body:
        # Same rule for artifacts: no per-response acknowledgement on a stream.
        return web.json_response(
            {"status": False, "error": "artifact is only supported on /api/query/sync"}, status=400)
    if "market" in body:
        # Same rule for market cards: no per-response acknowledgement on a stream.
        return web.json_response(
            {"status": False, "error": "market is only supported on /api/query/sync"}, status=400)
    if "stat" in body:
        return web.json_response(
            {"status": False, "error": "stat is only supported on /api/query/sync"}, status=400)
    if "steps" in body:
        # The stream already carries every progress event; the summary is a sync acknowledgement.
        return web.json_response(
            {"status": False, "error": "steps is only supported on /api/query/sync"}, status=400)
    if "history" in body:
        # A stream has no per-response contract ack, so a caller could not tell
        # whether this replica honored the history. Refuse rather than drop it.
        return web.json_response(
            {"status": False, "error": "structured history is only supported on /api/query/sync"},
            status=400,
        )

    user_id = body.get("user_id", "api-anonymous")
    timeout = body.get("timeout", DEFAULT_TIMEOUT)

    denied = _query_agent_auth_error(request, body)
    if denied is not None:
        return denied

    try:
        await _require_active_query_agent(body)
    except Exception as error:
        return _agent_error_response(error)

    cmd = _build_cmd(body)
    env = _build_env(body)

    log(f"stream: request prompt_chars={len(prompt)}")

    response = web.StreamResponse(
        status=200,
        headers={
            "Content-Type": "application/x-ndjson",
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
    await response.prepare(request)

    try:
        async with process(cmd, env) as (proc, stderr):
            async def stream_stdout():
                size = 0
                async for line in proc.stdout:
                    size += len(line)
                    if size > MAX_OUTPUT_BYTES:
                        raise ValueError("query output exceeds configured limit")
                    decoded = line.decode(errors="replace").rstrip("\n")
                    if not decoded:
                        continue
                    try:
                        event = json.loads(decoded)
                        if not isinstance(event, dict):
                            continue
                        if event.get("type") == "tool_budget":
                            log("stream: tool_budget")
                            continue
                        event["user_id"] = user_id
                        await response.write(json.dumps(event).encode() + b"\n")
                    except json.JSONDecodeError:
                        # Child diagnostics are not a public protocol or credential-safe output.
                        continue
                await proc.wait()
                await stderr
            await asyncio.wait_for(stream_stdout(), timeout=timeout)
            if proc.returncode != 0:
                await response.write(json.dumps({
                    "type": "error", "error": "Query engine failed",
                    "returncode": proc.returncode,
                }).encode() + b"\n")

    except asyncio.TimeoutError:
        await response.write(json.dumps({
            "type": "error",
            "error": f"Query timed out after {timeout}s",
        }).encode() + b"\n")
    except (ConnectionResetError, asyncio.CancelledError):
        raise
    except (ValueError, OSError):
        await response.write(json.dumps({"type": "error", "error": "Query engine failed"}).encode() + b"\n")

    await response.write_eof()
    return response


# ---------------------------------------------------------------------------
# Query — synchronous (buffered) response
# ---------------------------------------------------------------------------

@query_guard
async def query_sync(request: web.Request) -> web.Response:
    """
    Execute a SportsClaw query and return a single JSON response.

    Parses the engine's NDJSON output and extracts the result event.
    """
    body = await request.json()
    prompt = body.get("prompt")
    if not prompt:
        return web.json_response(
            {"status": False, "error": "prompt is required"}, status=400
        )

    user_id = body.get("user_id", "api-anonymous")
    timeout = body.get("timeout", DEFAULT_TIMEOUT)

    denied = _query_agent_auth_error(request, body)
    if denied is not None:
        return denied

    try:
        await _require_active_query_agent(body)
    except Exception as error:
        return _agent_error_response(error)

    if "progress" not in body:
        payload, status = await _query_sync_result(body, user_id, timeout)
        return web.json_response(payload, status=status)
    return await _progress_response(request, body, user_id, timeout)


async def _query_sync_result(body: dict, user_id: str, timeout: int, on_progress=None) -> tuple[dict, int]:
    """Runs one buffered query: the sync response body and its HTTP status."""
    prompt = body["prompt"]
    started_at = time.monotonic()
    cmd = _build_cmd(body)
    stream_text = on_progress is not None and _progress_contract(body) == RUN_PROGRESS_TEXT_CONTRACT
    if stream_text:
        cmd.append("--stream-text")
    watch = RunWatch(started_at, on_progress, text=stream_text)
    env = _build_env(body)
    stdin = _build_stdin(body)
    # Validated by query_guard. Its request text, context and answer stay out of logs.
    slip_input = body.get("slip")
    # Validated by query_guard. Artifact titles and HTML never reach the logs.
    artifact_input = body.get("artifact")
    # Validated by query_guard. Market questions and prices never reach the logs.
    market_input = body.get("market")
    # Validated by query_guard. Player names and game values never reach the logs.
    stat_input = body.get("stat")

    log(f"sync: request prompt_chars={len(prompt)} caller_history={'history' in body}")

    try:
        stdout_bytes, stderr_bytes, returncode = await buffered(
            cmd, env, timeout, stdin, until_result=True, on_line=watch.line)
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        # Stage times only (no prompt, tool input or answer): where a slow answer spent its time.
        log(f"sync: timing {watch.summary(elapsed_ms)}")

        stdout_text = stdout_bytes.decode() if stdout_bytes else ""


        log(f"sync: stdout={len(stdout_bytes)} bytes, "
            f"stderr={len(stderr_bytes)} bytes, "
            f"exit={returncode}")

        # Parse NDJSON lines from engine output
        result_text = None
        result_events = []
        manifest_events = []
        steps = [] if "steps" in body else None
        error_text = None
        images = []
        videos = []
        line_num = 0
        parse_failures = 0

        for raw_line in stdout_text.split("\n"):
            decoded = raw_line.strip()
            if not decoded:
                continue
            line_num += 1
            try:
                event = json.loads(decoded)
                if not isinstance(event, dict):
                    parse_failures += 1
                    continue
                etype = event.get("type")
                if etype == "result":
                    result_text = event.get("text", "")
                    result_events.append(event)
                elif etype == "error":
                    error_text = event.get("error", "Unknown error")
                elif etype == "manifest":
                    manifest_events.append(event)
                elif etype == "tool_finish" and steps is not None and len(steps) < MAX_RUN_STEPS:
                    step = _run_step(event)
                    if step is not None:
                        steps.append(step)
                elif etype in ("text_delta", "text_reset", "tool_budget"):
                    # RunWatch already handled this progress or timing marker.
                    continue
                elif etype == "image":
                    images.append({
                        "data": event.get("data", ""),
                        "mimeType": event.get("mimeType", "image/png"),
                        "prompt": event.get("prompt", ""),
                    })
                    log(f"sync: parsed image event, "
                        f"data length={len(event.get('data', ''))}")
                elif etype == "video":
                    videos.append({
                        "data": event.get("data", ""),
                        "mimeType": event.get("mimeType", "video/mp4"),
                        "prompt": event.get("prompt", ""),
                    })
                else:
                    log(f"sync: line {line_num} type={etype}")
            except json.JSONDecodeError as exc:
                parse_failures += 1
                log(f"sync: line {line_num} PARSE FAIL "
                    f"len={len(decoded)} err={exc}")
                continue

        if parse_failures:
            log(f"sync: {parse_failures} NDJSON line(s) failed to parse")

        if error_text or returncode != 0:
            # The engine's own error line (short, no prompt or answer text), so
            # a failed run's cause survives in the relay log.
            log(f"sync: engine error exit={returncode} error={_error_summary(error_text)}")
            return {
                "status": False,
                "error": error_text or "Query engine failed",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 500

        # A requested slip needs exactly one native result acknowledging this
        # exact input; an unrequested one is never passed through. No
        # acknowledgement is ever synthesized from the request.
        slip_result = None
        if result_text is not None and slip_input is not None:
            if len(result_events) == 1:
                slip_result = parse_slip_turn_result(result_events[0].get("slip"), slip_input)
            if slip_result is None:
                log("sync: slip acknowledgement missing or invalid")
                return {
                    "status": False,
                    "error": "slip acknowledgement missing or invalid",
                    "user_id": user_id,
                    "elapsed_ms": elapsed_ms,
                }, 502
        elif any("slip" in event for event in result_events):
            log("sync: unrequested slip result refused")
            return {
                "status": False,
                "error": "unrequested slip result",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 502

        # A requested artifact needs exactly one native result echoing this
        # request's nonce; an unrequested one is never passed through.
        artifact_result = None
        if result_text is not None and artifact_input is not None:
            if len(result_events) == 1:
                artifact_result = parse_artifact_turn_result(result_events[0].get("artifact"), artifact_input)
            if artifact_result is None:
                log("sync: artifact acknowledgement missing or invalid")
                return {
                    "status": False,
                    "error": "artifact acknowledgement missing or invalid",
                    "user_id": user_id,
                    "elapsed_ms": elapsed_ms,
                }, 502
            outcome = "submitted" if artifact_result["artifact"] else (artifact_result["reasonCode"] or "none")
            log(f"sync: artifact {outcome}")
        elif any("artifact" in event for event in result_events):
            log("sync: unrequested artifact result refused")
            return {
                "status": False,
                "error": "unrequested artifact result",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 502

        # A requested market turn needs exactly one native result echoing this
        # request's nonce; unrequested market cards are never passed through.
        market_result = None
        if result_text is not None and market_input is not None:
            if len(result_events) == 1:
                market_result = parse_market_turn_result(result_events[0].get("market"), market_input)
            if market_result is None:
                log("sync: market acknowledgement missing or invalid")
                return {
                    "status": False,
                    "error": "market acknowledgement missing or invalid",
                    "user_id": user_id,
                    "elapsed_ms": elapsed_ms,
                }, 502
            outcome = f"cards={len(market_result['markets'])}" if market_result["markets"] else (market_result["reasonCode"] or "none")
            log(f"sync: market {outcome}")
        elif any("market" in event for event in result_events):
            log("sync: unrequested market result refused")
            return {
                "status": False,
                "error": "unrequested market result",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 502

        # Same rule for stat cards: exactly one native result echoing this request's nonce.
        stat_result = None
        if result_text is not None and stat_input is not None:
            if len(result_events) == 1:
                stat_result = parse_stat_turn_result(result_events[0].get("stat"), stat_input)
            if stat_result is None:
                log("sync: stat acknowledgement missing or invalid")
                return {
                    "status": False,
                    "error": "stat acknowledgement missing or invalid",
                    "user_id": user_id,
                    "elapsed_ms": elapsed_ms,
                }, 502
            log(f"sync: stat cards={len(stat_result['cards'])}" if stat_result["cards"] else f"sync: stat {stat_result['reasonCode'] or 'none'}")
        elif any("stat" in event for event in result_events):
            log("sync: unrequested stat result refused")
            return {
                "status": False,
                "error": "unrequested stat result",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 502

        if result_text is not None:
            resp = {
                "status": True,
                "text": result_text,
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }
            if body.get("history_mode") == "caller" and "history" in body:
                # Bind success to this query's contract, not a different replica's capabilities.
                resp["history_contract"] = HISTORY_CONTRACT
                resp["session_id"] = body.get("session_id")
            if slip_result is not None:
                resp["slip"] = slip_result
            if artifact_result is not None:
                resp["artifact"] = artifact_result
                # Non-authoritative diagnostics, only after the typed nonce gate passed.
                verification = _report_verification(manifest_events)
                if verification is not None:
                    resp["report_verification"] = verification
            if market_result is not None:
                resp["market"] = market_result
            if stat_result is not None:
                resp["stat"] = stat_result
            if "steps" in body:
                resp["steps"] = {"contract": RUN_STEPS_CONTRACT, "steps": steps}
                log(f"sync: {len(resp['steps']['steps'])} step(s)")
            if images:
                resp["images"] = images
                log(f"sync: returning {len(images)} image(s)")
            if videos:
                resp["videos"] = videos
                log(f"sync: returning {len(videos)} video(s)")
            return resp, 200

        # Fallback: no result event parsed
        log(f"sync: no result event found in {line_num} lines")
        if returncode == 0:
            return {
                "status": False,
                "error": "Query completed without a result event",
                "user_id": user_id,
                "elapsed_ms": elapsed_ms,
            }, 502
        else:
            return {
                "status": False,
                "error": "Query engine failed",
                "returncode": returncode,
                "elapsed_ms": elapsed_ms,
            }, 500

    except asyncio.TimeoutError:
        return {
            "status": False,
            "error": f"Query timed out after {timeout}s",
        }, 504
    except (ValueError, OSError):
        return {"status": False, "error": "Query engine failed"}, 502


# ---------------------------------------------------------------------------
# Highlights job API — typed async jobs over the deterministic clipping core
# ---------------------------------------------------------------------------

HIGHLIGHTS_AUTH_HEADER = "X-Auth-Token"


def _highlights_auth_error(request: web.Request) -> web.Response | None:
    """Fail-closed bearer gate for every /api/highlights/* route.

    Core API provisions HIGHLIGHTS_API_TOKEN into the relay's environment and
    Client API sends it as X-Auth-Token. Without a configured secret the
    highlights API is unavailable (503); a missing or mismatched token is 401.
    Rights/provenance in the request body remain typed evidence supplied by
    the authenticated project caller — Client API is the authoritative
    rights/canonical gate, the relay enforces presence plus caller identity.
    """
    expected = os.environ.get("HIGHLIGHTS_API_TOKEN", "")
    if not expected:
        return web.json_response(
            {"status": False,
             "error": "highlights API is unavailable — no API token is configured"},
            status=503,
        )
    supplied = request.headers.get(HIGHLIGHTS_AUTH_HEADER, "")
    if not supplied or not secrets.compare_digest(
        supplied.encode("utf-8"), expected.encode("utf-8")
    ):
        return web.json_response(
            {"status": False,
             "error": f"invalid or missing {HIGHLIGHTS_AUTH_HEADER}"},
            status=401,
        )
    return None


async def highlights_create(request: web.Request) -> web.Response:
    """POST /api/highlights/jobs — validate strictly and enqueue a job."""
    denied = _highlights_auth_error(request)
    if denied is not None:
        return denied
    manager = request.app["highlights_manager"]
    try:
        body = await request.json()
    except Exception:
        return web.json_response(
            {"status": False, "error": "request body must be valid JSON"}, status=400
        )
    try:
        job = await manager.create(body)
        return web.json_response({"status": True, **job}, status=202)
    except JobError as e:
        return web.json_response({"status": False, "error": str(e)}, status=e.status)
    except Exception as e:
        # Never leak stack traces or internals to the client.
        log(f"highlights create: {type(e).__name__}: {e}")
        return web.json_response({"status": False, "error": "internal error"}, status=500)


async def highlights_status(request: web.Request) -> web.Response:
    """GET /api/highlights/jobs/{job_id} — persisted job state."""
    denied = _highlights_auth_error(request)
    if denied is not None:
        return denied
    manager = request.app["highlights_manager"]
    try:
        job = manager.get(request.match_info.get("job_id", ""))
        return web.json_response({"status": True, **job})
    except JobError as e:
        return web.json_response({"status": False, "error": str(e)}, status=e.status)
    except Exception as e:
        log(f"highlights status: {type(e).__name__}: {e}")
        return web.json_response({"status": False, "error": "internal error"}, status=500)


async def highlights_cancel(request: web.Request) -> web.Response:
    """POST /api/highlights/jobs/{job_id}/cancel — terminate and finalize."""
    denied = _highlights_auth_error(request)
    if denied is not None:
        return denied
    manager = request.app["highlights_manager"]
    try:
        job = await manager.cancel(request.match_info.get("job_id", ""))
        return web.json_response({"status": True, **job})
    except JobError as e:
        return web.json_response({"status": False, "error": str(e)}, status=e.status)
    except Exception as e:
        log(f"highlights cancel: {type(e).__name__}: {e}")
        return web.json_response({"status": False, "error": "internal error"}, status=500)


async def highlights_artifacts(request: web.Request) -> web.Response:
    """GET /api/highlights/jobs/{job_id}/artifacts — manifest and clip paths.

    Returns metadata and filesystem references only, never inline video bytes.
    """
    denied = _highlights_auth_error(request)
    if denied is not None:
        return denied
    manager = request.app["highlights_manager"]
    try:
        artifacts = manager.artifacts(request.match_info.get("job_id", ""))
        return web.json_response({"status": True, **artifacts})
    except JobError as e:
        return web.json_response({"status": False, "error": str(e)}, status=e.status)
    except Exception as e:
        log(f"highlights artifacts: {type(e).__name__}: {e}")
        return web.json_response({"status": False, "error": "internal error"}, status=500)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _timestamp() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


def _build_cmd(body: dict) -> list[str]:
    """Build the sportsclaw CLI command from the request body."""
    prompt = body["prompt"]
    cmd = [SPORTSCLAW_BIN, SPORTSCLAW_ENTRY, "--pipe", prompt]

    user_id = body.get("user_id")
    if user_id:
        cmd.extend(["--user", user_id])
    if body.get("session_id") is not None:
        cmd.extend(["--session-id", body["session_id"]])
    if body.get("history_mode") is not None:
        cmd.extend(["--history-mode", body["history_mode"]])
    if body.get("history") is not None:
        cmd.append("--history-stdin")

    agent_id = body.get("agent_id")
    if agent_id is not None:
        cmd.extend(["--agent", _validate_agent_id(agent_id)])

    if body.get("_delegated") is True:
        cmd.append("--delegated")

    if body.get("tools") == "none":
        cmd.append("--no-tools")
    if body.get("max_turns") is not None:
        cmd.extend(["--max-turns", str(body["max_turns"])])
    if body.get("time_zone") is not None:
        cmd.extend(["--time-zone", _validate_time_zone(body["time_zone"])])

    system_prompt = body.get("system_prompt")
    if system_prompt:
        cmd.extend(["--system-prompt", system_prompt])

    if body.get("verbose"):
        cmd.append("--verbose")

    fmt = body.get("format")
    if fmt:
        cmd.append(f"--format={fmt}")

    return cmd


# Mirrors VerificationOutcome in src/run-manifest.ts.
_VERIFICATION_OUTCOMES = {"kept", "flagged", "corrected", "withheld", "unverified"}


def _report_verification(manifest_events: list) -> dict | None:
    """Closed outcome and flagged-claim count from the one flat native manifest event.

    Never copies claims, the draft, HTML or any other value; anything malformed is omitted.
    """
    if len(manifest_events) != 1:
        return None
    run = manifest_events[0].get("run")
    verification = run.get("verification") if isinstance(run, dict) else None
    if not isinstance(verification, dict):
        return None
    outcome = verification.get("outcome")
    if not isinstance(outcome, str) or outcome not in _VERIFICATION_OUTCOMES:
        return None
    claims = verification.get("flagged_claims")
    if claims is None:
        return {"outcome": outcome}
    if not isinstance(claims, list):
        return None
    return {"outcome": outcome, "flagged_claim_count": len(claims)}


RUN_STEPS_CONTRACT = "run-steps-v1"
_STEP_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
MAX_RUN_STEPS = 50
MAX_STEP_MS = 24 * 60 * 60 * 1000


def _error_summary(error, limit=200):
    """One short line for an engine error event, whatever its shape."""
    if error is None:
        return "none"
    if isinstance(error, dict):
        inner = error.get("message") or error.get("error")
        text = inner if isinstance(inner, str) else json.dumps(error, default=str)
    else:
        text = str(error)
    return " ".join(text.split())[:limit]


def _run_step(event: dict) -> dict | None:
    """Keep only display metadata from a valid tool finish event."""
    name, skill = event.get("toolName"), event.get("skillName")
    duration, success = event.get("durationMs"), event.get("success")
    if not isinstance(name, str) or not _STEP_NAME.fullmatch(name) or type(success) is not bool:
        return None
    # Booleans are never numbers; NaN and infinity fail the range check.
    if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not 0 <= duration <= MAX_STEP_MS:
        return None
    return {
        "toolName": name,
        "skillName": skill if isinstance(skill, str) and _STEP_NAME.fullmatch(skill) else None,
        "durationMs": int(round(duration)),
        "success": success,
    }


RUN_PROGRESS_CONTRACT = "run-progress-v1"
# v2 = v1 plus {"type": "text", "step", "delta"} and {"type": "text_reset"} lines: the answer as the
# model writes it. The response line stays the authoritative answer (later passes may rewrite it).
RUN_PROGRESS_TEXT_CONTRACT = "run-progress-v2"
RUN_PROGRESS_CONTRACTS = (RUN_PROGRESS_CONTRACT, RUN_PROGRESS_TEXT_CONTRACT)
# Bounds on what one text line may carry; the engine coalesces to ~60 ms so real deltas are small.
MAX_TEXT_DELTA_CHARS = 16_384
MAX_TEXT_STEP = 1_000


def _progress_contract(body: dict) -> str | None:
    """The requested progress contract, or None when the request's progress field is not exactly one."""
    progress = body.get("progress")
    if isinstance(progress, dict) and len(progress) == 1 and progress.get("contract") in RUN_PROGRESS_CONTRACTS:
        return progress["contract"]
    return None

# A progress stream writes a heartbeat line at least this often, so proxies keep it open.
PROGRESS_HEARTBEAT_SECONDS = 10
# Phase labels are the engine's own text (agent and model names): only these known stages are passed on.
_PHASES = (("Loading memory", "memory"), ("Routing to skills", "routing"))


class RunWatch:
    """Watches one run's stdout lines: stage times for the log, and display-only progress.

    Progress carries a stage, a tool's name and skill, its duration and whether it
    succeeded: never a prompt, a tool input or output, an error text or a phase
    label (those name agents and models). With `text` (run-progress-v2) it also
    passes on the answer text as the model writes it; that text goes to the
    caller only, never to the log (the timing line counts characters).
    """

    def __init__(self, started_at: float, on_progress=None, text: bool = False):
        self.started_at = started_at
        self.on_progress = on_progress
        self.text = text
        self.marks: dict[str, int] = {}
        self.tools = 0
        self.tool_ms = 0
        self.text_chars = 0

    def _ms(self) -> int:
        return int((time.monotonic() - self.started_at) * 1000)

    def _mark(self, name: str, at: int) -> None:
        self.marks.setdefault(name, at)

    def line(self, raw: bytes) -> None:
        if not raw.strip():
            return
        try:
            event = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            return
        if not isinstance(event, dict):
            return
        progress = self._progress(event, self._ms())
        if progress is not None and self.on_progress is not None:
            self.on_progress(progress)

    def _progress(self, event: dict, at: int) -> dict | None:
        etype = event.get("type")
        if etype == "tool_budget":
            self._mark("tool_budget", at)
            return None
        if etype == "start":
            self._mark("start", at)
            return {"type": "progress", "stage": "started", "at_ms": at}
        if etype == "phase":
            label = event.get("label")
            stage = next((name for prefix, name in _PHASES if label == prefix), "thinking")
            self._mark(stage, at)
            return {"type": "progress", "stage": stage, "at_ms": at}
        if etype == "tool_start":
            name, skill = event.get("toolName"), event.get("skillName")
            if not isinstance(name, str) or not _STEP_NAME.fullmatch(name):
                return None
            self._mark("first_tool", at)
            return {"type": "progress", "stage": "tool_start", "at_ms": at, "tool": name,
                    "skill": skill if isinstance(skill, str) and _STEP_NAME.fullmatch(skill) else None}
        if etype == "tool_finish":
            step = _run_step(event)
            if step is None:
                return None
            self.tools += 1
            self.tool_ms += step["durationMs"]
            return {"type": "progress", "stage": "tool_finish", "at_ms": at, "tool": step["toolName"],
                    "skill": step["skillName"], "ms": step["durationMs"], "ok": step["success"]}
        if etype == "synthesizing":
            self._mark("writing", at)
            return {"type": "progress", "stage": "writing", "at_ms": at}
        if etype == "text_delta" and self.text:
            step, delta = event.get("step"), event.get("delta")
            if (not isinstance(step, int) or isinstance(step, bool) or not 0 <= step <= MAX_TEXT_STEP
                    or not isinstance(delta, str) or not delta or len(delta) > MAX_TEXT_DELTA_CHARS):
                return None
            self._mark("first_text", at)
            self.text_chars += len(delta)
            return {"type": "text", "step": step, "delta": delta}
        if etype == "text_reset" and self.text:
            return {"type": "text_reset"}
        if etype == "result":
            self._mark("result", at)
        return None

    def summary(self, elapsed_ms: int) -> str:
        marks = " ".join(f"{name}_ms={self.marks[name]}" for name in
                         ("start", "memory", "routing", "thinking", "first_tool", "tool_budget", "writing", "first_text", "result")
                         if name in self.marks)
        text = f" text_chars={self.text_chars}" if self.text else ""
        return f"{marks} tools={self.tools} tool_ms={self.tool_ms}{text} total_ms={elapsed_ms}".strip()


async def _progress_response(request: web.Request, body: dict, user_id: str, timeout: int) -> web.StreamResponse:
    """`run-progress-v1`/`v2`: the same sync run, as NDJSON. Progress lines (and with v2 text lines)
    while it runs, then exactly one `{"type": "response", "http_status", "body"}` line holding what
    the plain sync route returns.

    A caller that loses the stream before the response line knows nothing about the outcome.
    """
    response = web.StreamResponse(status=200, headers={
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })
    await response.prepare(request)
    queue: asyncio.Queue = asyncio.Queue()
    run = asyncio.create_task(_query_sync_result(body, user_id, timeout, on_progress=queue.put_nowait))

    async def write(event: dict) -> None:
        await response.write(json.dumps(event).encode() + b"\n")

    try:
        while not run.done() or not queue.empty():
            getter = asyncio.ensure_future(queue.get())
            done, _ = await asyncio.wait({getter, run}, timeout=PROGRESS_HEARTBEAT_SECONDS,
                                         return_when=asyncio.FIRST_COMPLETED)
            if getter in done:
                await write(getter.result())
                continue
            getter.cancel()
            if not done:
                await write({"type": "heartbeat"})
        try:
            payload, status = run.result()
        except asyncio.TimeoutError:
            payload, status = {"status": False, "error": f"Query timed out after {timeout}s"}, 504
        except (ValueError, OSError):
            payload, status = {"status": False, "error": "Query engine failed"}, 502
        await write({"type": "response", "http_status": status, "body": payload})
        await response.write_eof()
    except (ConnectionResetError, asyncio.CancelledError):
        # The caller left: the run is cancelled with its connection, as on the plain sync route.
        run.cancel()
        raise
    return response


def _build_stdin(body: dict) -> bytes | None:
    """Caller history (with its images and opt-in slip/artifact/market) rides on the child's stdin, never argv, the environment or logs."""
    if body.get("history") is None:
        return None
    payload = {"history": body["history"]}
    if body.get("images"):
        payload["images"] = body["images"]
    if body.get("slip") is not None:
        payload["slip"] = body["slip"]
    if body.get("artifact") is not None:
        payload["artifact"] = body["artifact"]
    if body.get("market") is not None:
        payload["market"] = body["market"]
    if body.get("stat") is not None:
        payload["stat"] = body["stat"]
    return json.dumps(payload).encode()


def _build_env(body: dict | None = None) -> dict[str, str]:
    """
    Build environment for the subprocess.

    Inherits critical env vars and allows per-request overrides for
    provider, model, and user-specific API keys.
    """
    env = dict(os.environ)
    # The relay's own credential never reaches the engine or its tools.
    env.pop("AGENTS_API_TOKEN", None)

    if body:
        if body.get("provider"):
            env["SPORTSCLAW_PROVIDER"] = body["provider"]
        if body.get("model"):
            env["SPORTSCLAW_MODEL"] = body["model"]
        if body.get("api_key"):
            # Determine the right env var based on provider
            provider = body.get("provider", env.get("SPORTSCLAW_PROVIDER", "anthropic"))
            # Mirrors PROVIDER_API_KEY_ENV in src/config.ts. A provider missing
            # here silently lands the caller's key in ANTHROPIC_API_KEY, so the
            # run authenticates with the wrong credential instead of failing.
            key_map = {
                "anthropic": "ANTHROPIC_API_KEY",
                "openai": "OPENAI_API_KEY",
                "google": "GOOGLE_GENERATIVE_AI_API_KEY",
                "azure-foundry": "AZURE_FOUNDRY_API_KEY",
                "openai-compatible": "OPENAI_COMPATIBLE_API_KEY",
                "gateway": "AI_GATEWAY_API_KEY",
            }
            env_var = key_map.get(provider)
            if env_var is None:
                raise web.HTTPBadRequest(
                    text=json.dumps({
                        "status": False,
                        "error": f"unsupported provider for api_key override: {provider}",
                    }),
                    content_type="application/json",
                )
            env[env_var] = body["api_key"]
            # A caller's own key must be the one used: never route it via the
            # shared AI Gateway credential or the relay's own Vertex identity.
            env.pop("SPORTSCLAW_LLM_GATEWAY", None)
            env.pop("GOOGLE_AUTH_MODE", None)
        if body.get("images") and body.get("history") is None:
            env["SPORTSCLAW_INBOUND_IMAGES"] = json.dumps(body["images"])

    return env


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------

# Seconds between MCP cache warm-ups (0 turns them off). The engine caches each
# server's tools and pod inventory for an hour; a query that finds no fresh
# cache rediscovers them, ~5 s on a new pod. Warming at start and every 45 min
# keeps the cache fresh, so no question pays that.
MCP_WARM_SECONDS = int(os.environ.get("RELAY_MCP_WARM_SECONDS", "2700"))


async def _warm_mcp_cache(app: web.Application) -> None:
    while True:
        try:
            stdout, _stderr, code = await buffered(
                [SPORTSCLAW_BIN, SPORTSCLAW_ENTRY, "mcp", "warm"], _build_env(), 60)
            log(f"mcp warm: exit={code} {stdout.decode(errors='replace').strip()[:200]}")
        except asyncio.CancelledError:
            raise
        except Exception as e:  # A failed warm-up only means the next query discovers.
            log(f"mcp warm: failed ({type(e).__name__})")
        await asyncio.sleep(MCP_WARM_SECONDS)


# Seconds between prediction-market warm-ups (0, the default, turns them off).
# Each tool call is a new process, so the data package keeps venue responses in
# a disk cache shared by every process on the pod. A day's slate read fills
# it (venue catalogs, events, prices), so the first odds question on a pod does
# not pay a cold crawl of every venue. The cache TTLs are short (about 1-2 min
# for events), so the interval should be too.
MARKETS_WARM_SECONDS = int(os.environ.get("RELAY_MARKETS_WARM_SECONDS", "0"))
MARKETS_WARM_SPORTS = [
    s.strip().lower() for s in os.environ.get("RELAY_MARKETS_WARM_SPORTS", "nba").split(",")
    if re.fullmatch(r"[a-z]{2,12}", s.strip().lower())
]


async def _warm_markets_cache(app: web.Application) -> None:
    python = os.environ.get("PYTHON_PATH") or "python3"
    while True:
        for sport in MARKETS_WARM_SPORTS:
            started = time.monotonic()
            try:
                _stdout, _stderr, code = await buffered(
                    [python, "-m", "sports_skills", "markets", "get_todays_markets", f"--sport={sport}"],
                    _build_env(), 90)
                log(f"markets warm: sport={sport} exit={code} ms={int((time.monotonic() - started) * 1000)}")
            except asyncio.CancelledError:
                raise
            except Exception as e:  # A failed warm-up only means the next question reads cold.
                log(f"markets warm: sport={sport} failed ({type(e).__name__})")
        await asyncio.sleep(MARKETS_WARM_SECONDS)


async def _start_mcp_warm(app: web.Application) -> None:
    if MCP_WARM_SECONDS > 0:
        app["mcp_warm"] = asyncio.create_task(_warm_mcp_cache(app))
    if MARKETS_WARM_SECONDS > 0 and MARKETS_WARM_SPORTS:
        app["markets_warm"] = asyncio.create_task(_warm_markets_cache(app))


async def _stop_mcp_warm(app: web.Application) -> None:
    for name in ("mcp_warm", "markets_warm"):
        task = app.get(name)
        if task is not None:
            task.cancel()


def create_app() -> web.Application:
    app = web.Application()
    # Test doubles of web.Application may have no lifecycle signals.
    if hasattr(app, "on_startup") and hasattr(app, "on_cleanup"):
        app.on_startup.append(_start_mcp_warm)
        app.on_cleanup.append(_stop_mcp_warm)
    app.router.add_get("/health", health)
    app.router.add_get("/api/skills", list_skills)
    app.router.add_get("/api/capabilities", capabilities)
    app.router.add_post("/api/query", query_stream)
    app.router.add_post("/api/query/sync", query_sync)
    register_decision_routes(
        app, auth_error=_agents_auth_error, node_bin=SPORTSCLAW_BIN,
        entry=SPORTSCLAW_ENTRY, build_env=_build_env,
        max_concurrency=MAX_QUERY_CONCURRENCY,
    )
    # Same token gate and shared slot counter; server env only (no request
    # body reaches _build_env), so provider/model are never request-owned.
    register_watch_intent_routes(
        app, auth_error=_agents_auth_error, node_bin=SPORTSCLAW_BIN,
        entry=SPORTSCLAW_ENTRY, build_env=_build_env,
        max_concurrency=MAX_QUERY_CONCURRENCY,
    )
    app.router.add_get("/api/agents", agents_list)
    app.router.add_post("/api/agents", agents_create)
    app.router.add_post("/api/agents/delegate", agents_delegate)
    app.router.add_get("/api/agents/{agent_id}", agents_get)
    app.router.add_patch("/api/agents/{agent_id}", agents_patch)

    app["highlights_manager"] = HighlightsJobManager(
        jobs_root=os.environ.get("HIGHLIGHTS_JOBS_ROOT", "/data/highlights-jobs"),
        media_root=os.environ.get("HIGHLIGHTS_MEDIA_ROOT", "/data/media"),
        cmd_prefix=[SPORTSCLAW_BIN, SPORTSCLAW_ENTRY],
        max_concurrency=int(os.environ.get("HIGHLIGHTS_MAX_CONCURRENCY", 1)),
        max_queue=int(os.environ.get("HIGHLIGHTS_MAX_QUEUE", 8)),
        job_timeout_sec=int(os.environ.get("HIGHLIGHTS_JOB_TIMEOUT", 900)),
        job_ttl_sec=int(os.environ.get("HIGHLIGHTS_JOB_TTL_SEC", DEFAULT_JOB_TTL_SEC)),
        max_storage_bytes=int(os.environ.get("HIGHLIGHTS_MAX_STORAGE_BYTES",
                                             DEFAULT_MAX_STORAGE_BYTES)),
        max_job_output_bytes=int(os.environ.get("HIGHLIGHTS_MAX_JOB_OUTPUT_BYTES",
                                                DEFAULT_MAX_JOB_OUTPUT_BYTES)),
    )
    app.router.add_post("/api/highlights/jobs", highlights_create)
    app.router.add_get("/api/highlights/jobs/{job_id}", highlights_status)
    app.router.add_post("/api/highlights/jobs/{job_id}/cancel", highlights_cancel)
    app.router.add_get("/api/highlights/jobs/{job_id}/artifacts", highlights_artifacts)
    return app


def main() -> None:
    log(f"Starting on port {PORT}")
    # SIGTERM stops admission. Allow an already queued request to run and flush its final line.
    web.run_app(
        create_app(), host="0.0.0.0", port=PORT, handler_cancellation=True,
        shutdown_timeout=max(0, QUERY_QUEUE_SECONDS) + MAX_QUERY_TIMEOUT + 10,
    )


if __name__ == "__main__":
    main()
