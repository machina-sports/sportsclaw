"""Bounded subprocess lifecycle shared by query and discovery endpoints."""
import asyncio
import os
import re
import signal
import sys
import time
from contextlib import asynccontextmanager

MAX_OUTPUT_BYTES = 32 * 1024 * 1024
MAX_STDERR_BYTES = 64 * 1024
EXIT_POLL_SECONDS = 0.02
# How long a child may keep running after its result line (deferred memory steps) before it is killed.
LINGER_SECONDS = 90
# At most this many children linger at once; past it, a query waits for its child to exit, as before #304.
# Measured 2026-12-02 (macOS, 3 live queries): a child peaks at 308 MB answering and 128 MB after its result;
# the relay itself is 43 MB. Pod limit 1 Gi (k8s/base): (1024 - 43 - 308) // 128 = 5 beside one answer in flight.
MAX_LINGERING = 5
# Lingering children; each holds its reaper task (proc.reaper), so the task is never garbage-collected.
_lingering = set()
EVENT_PREFIX = re.compile(rb'^\s*\{\s*"type"\s*:\s*"(start|result|error|tool_start|tool_finish|manifest)"')


async def drain(reader, limit, *, truncate=False, observe=None):
    chunks, size = [], 0
    while True:
        chunk = await reader.read(65536)
        if not chunk:
            return b"".join(chunks)
        if size + len(chunk) > limit and not truncate:
            raise ValueError("query output exceeds configured limit")
        if observe is not None:
            observe(chunk)
        if size < limit:
            chunks.append(chunk[:limit - size])
        size += len(chunk)


def kill_group(proc):
    # Each child owns a new session, so this never signals the relay's group.
    # PermissionError: macOS reports EPERM when only unreaped zombies remain.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        if sys.platform != 'darwin':
            raise


async def stop(proc):
    kill_group(proc)
    await proc.wait()


async def _reap_later(proc, stderr, seconds):
    try:
        deadline = time.monotonic() + seconds
        while proc.returncode is None and time.monotonic() < deadline:
            await asyncio.sleep(0.5)
    finally:
        try:
            await stop(proc)
            stderr.cancel()
            await asyncio.gather(stderr, return_exceptions=True)
        finally:
            _lingering.discard(proc)


async def finish_stdin(writer):
    # Mirrors asyncio's communicate(): a child that stops reading is not an error.
    try:
        await writer.drain()
    except (BrokenPipeError, ConnectionResetError):
        pass
    try:
        writer.close()
        await writer.wait_closed()
    except (BrokenPipeError, ConnectionResetError):
        pass


@asynccontextmanager
async def process(cmd, env, *, with_stdin=False):
    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        *cmd, env=env, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, start_new_session=True,
        stdin=asyncio.subprocess.PIPE if with_stdin else None,
        limit=MAX_OUTPUT_BYTES,
    ))
    try:
        proc = await asyncio.shield(spawn)
    except asyncio.CancelledError:
        proc = await spawn
        await stop(proc)
        raise
    stderr = asyncio.create_task(drain(proc.stderr, MAX_STDERR_BYTES, truncate=True))
    try:
        yield proc, stderr
    finally:
        if getattr(proc, "linger", None):
            # The caller has its result; the child finishes its post-answer work, then is reaped.
            proc.reaper = asyncio.create_task(_reap_later(proc, stderr, proc.linger))
        else:
            # Shield cleanup from the HTTP handler's cancellation. Always reap.
            cleanup = asyncio.create_task(stop(proc))
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await cleanup
                raise
            finally:
                stderr.cancel()
                await asyncio.gather(stderr, return_exceptions=True)


# A progress observer sees whole lines up to this size; a longer line (a big tool input) is skipped for it.
MAX_OBSERVED_LINE_BYTES = 256 * 1024


def _line_splitter(on_line):
    """Feeds on_line each complete stdout line, without its newline. Never raises into the pump."""
    state = {"buf": b"", "skip": False}

    def feed(chunk):
        lines = chunk.split(b'\n')
        for part in lines[:-1]:
            line, skip = state["buf"] + part, state["skip"]
            state["buf"], state["skip"] = b"", False
            if not skip:
                try:
                    on_line(line)
                except Exception:  # an observer is never allowed to break the run
                    pass
        if not state["skip"]:
            state["buf"] += lines[-1]
            if len(state["buf"]) > MAX_OBSERVED_LINE_BYTES:
                state["buf"], state["skip"] = b"", True
    return feed


async def buffered(cmd, env, timeout, stdin=None, *, until_result=False, on_line=None):
    """until_result: return as soon as a complete result line is out; the child may finish in the background.
    on_line: called with each complete stdout line as it arrives (progress), never with partial lines."""
    started = time.monotonic()
    feed = _line_splitter(on_line) if on_line is not None else None
    async with process(cmd, env, with_stdin=stdin is not None) as (proc, stderr):
        prefix = b''
        last_event = 'none'
        result_observed = False
        stdin_done = stdin is None
        seen = [] if until_result else None
        cap_logged = False

        def observe(chunk):
            nonlocal prefix, last_event, result_observed
            if seen is not None:
                seen.append(chunk)
            if feed is not None:
                feed(chunk)
            lines = chunk.split(b'\n')
            for line in lines[:-1]:
                match = EVENT_PREFIX.match(prefix + line[:96])
                if match:
                    last_event = match[1].decode('ascii')
                    result_observed |= last_event == 'result'
                prefix = b''
            prefix = (prefix + lines[-1][:96])[:96]

        async def collect():
            # stdout, stderr and stdin are all pumped concurrently so no pipe
            # can back-pressure another.
            nonlocal stdin_done, cap_logged
            stdout = asyncio.create_task(drain(proc.stdout, MAX_OUTPUT_BYTES, observe=observe))
            input_task = None
            try:
                if stdin is not None:
                    try:
                        proc.stdin.write(stdin)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    input_task = asyncio.create_task(finish_stdin(proc.stdin))

                # Watch the child's own exit status rather than proc.wait() or
                # pipe EOF: both can be held back by a descendant that
                # inherited a pipe and outlives the child.
                while proc.returncode is None:
                    if until_result and result_observed:
                        # Reserve the slot here, with no await before the add, so concurrent queries cannot overshoot the cap.
                        if len(_lingering) < MAX_LINGERING:
                            proc.linger = LINGER_SECONDS
                            _lingering.add(proc)
                            return b"".join(seen), b"", 0
                        if not cap_logged:
                            cap_logged = True
                            print(f"[relay] linger cap reached ({MAX_LINGERING}); waiting for the child to exit", flush=True)
                    if stdout.done():
                        stdout.result()  # surface an output-cap overflow now
                    if input_task and input_task.done():
                        input_task.result()
                        stdin_done = True
                    await asyncio.sleep(EXIT_POLL_SECONDS)
                returncode = proc.returncode
                # The child is gone: kill what is left of its group so every
                # inherited pipe end closes, then read the bytes to EOF.
                if not stdout.done() or not stderr.done():
                    _, pending = await asyncio.wait((stdout, stderr), timeout=EXIT_POLL_SECONDS)
                    if pending:
                        kill_group(proc)
                if input_task:
                    await input_task
                    stdin_done = True
                return await stdout, await stderr, returncode
            finally:
                stdout.cancel()
                if input_task is None:
                    await asyncio.gather(stdout, return_exceptions=True)
                else:
                    input_task.cancel()
                    await asyncio.gather(stdout, input_task, return_exceptions=True)
        try:
            return await asyncio.wait_for(collect(), timeout)
        except asyncio.TimeoutError:
            if until_result and result_observed:
                # Waiting at the linger cap: keep the answer; the child is killed and its memory write is lost.
                return b"".join(seen), b"", 0
            print(f"[relay] buffered timeout elapsed_ms={int((time.monotonic() - started) * 1000)} "
                  f"stdin_done={stdin_done} last_event={last_event} "
                  f"result_observed={result_observed} exit={proc.returncode}", flush=True)
            raise
