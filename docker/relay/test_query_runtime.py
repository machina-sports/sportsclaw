"""Regression tests for the bounded subprocess lifecycle in query_runtime.

Every test spawns real child processes with ``sys.executable``; nothing here
touches the network.
"""
import asyncio
import contextlib
import io
import json
import os
import signal
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import query_runtime  # noqa: E402

# How long a lingering descendant keeps an inherited pipe open. Far longer
# than any timeout used below, so a test can only pass if buffered() stops
# waiting for pipe EOF once the direct child has exited.
HOLD_SECONDS = 60
CALL_TIMEOUT = 5.0

# Direct child: spawns a descendant that inherits exactly one of stdout/stderr
# (the other is /dev/null), records the descendant pid, emits its complete
# output, and exits zero while the descendant keeps the pipe open.
HOLDER_PARENT = r"""
import os, subprocess, sys
held, payload_path, pid_path, hold = sys.argv[1:5]
redirect = {"stdout": subprocess.DEVNULL} if held == "stderr" else {"stderr": subprocess.DEVNULL}
child = subprocess.Popen(
    [sys.executable, "-c", "import sys, time; time.sleep(float(sys.argv[1]))", hold],
    stdin=subprocess.DEVNULL, **redirect)
tmp = pid_path + ".tmp"
with open(tmp, "w") as fh:
    fh.write(str(child.pid))
os.replace(tmp, pid_path)
sys.stderr.write("parent-diagnostic\n")
sys.stderr.flush()
with open(payload_path, "rb") as fh:
    sys.stdout.buffer.write(fh.read())
sys.stdout.buffer.flush()
os._exit(0)
"""

# Direct child: closes fd 0 before reading any of it, reports an NDJSON error
# and exits nonzero.
EARLY_CLOSER = r"""
import os, sys
os.close(0)
os.write(1, sys.argv[1].encode())
os.write(2, b"fatal: rejected before reading stdin\n")
os._exit(3)
"""

# Direct child: emits progress but never a result, and never exits by itself.
NO_RESULT = r"""
import json, os, sys, time
pid_path, hold = sys.argv[1:3]
tmp = pid_path + ".tmp"
with open(tmp, "w") as fh:
    fh.write(str(os.getpid()))
os.replace(tmp, pid_path)
sys.stdout.write(json.dumps({"type": "progress", "seq": 0}) + "\n")
sys.stdout.flush()
time.sleep(float(hold))
"""


def ndjson_payload(progress_lines=4000):
    """Several pipe-buffers worth of NDJSON ending in a result line."""
    lines = [json.dumps({"type": "progress", "seq": i, "pad": "x" * 40})
             for i in range(progress_lines)]
    lines.append(json.dumps({"type": "result", "subtype": "success", "result": "done"}))
    return ("\n".join(lines) + "\n").encode()


def kill_quietly(pid):
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


async def wait_gone(pid, deadline=5.0):
    """True once ``pid`` no longer exists (killed and reaped)."""
    end = time.monotonic() + deadline
    while True:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        if time.monotonic() >= end:
            return False
        await asyncio.sleep(0.05)


class QueryRuntimeTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.pid_path = self.tmp / "pid"
        self.addCleanup(self._kill_recorded_pid)
        self.env = dict(os.environ)

    def _kill_recorded_pid(self):
        # Safety net so a failing (RED) run never leaks a sleeping process.
        try:
            kill_quietly(int(self.pid_path.read_text()))
        except (FileNotFoundError, ValueError):
            pass

    def recorded_pid(self):
        return int(self.pid_path.read_text())


class TimeoutDiagnosticsTest(QueryRuntimeTestCase):
    async def test_logs_result_before_exit_without_logging_payload(self):
        out = io.StringIO()
        script = 'import time; print(\'{"type":"result","text":"private-marker"}\', flush=True); time.sleep(60)'
        with contextlib.redirect_stdout(out), self.assertRaises(asyncio.TimeoutError):
            await query_runtime.buffered([sys.executable, "-c", script], self.env, 1)
        self.assertIn("result_observed=True", out.getvalue())
        self.assertIn("exit=None", out.getvalue())
        self.assertNotIn("private-marker", out.getvalue())


class DescendantHoldsPipeTest(QueryRuntimeTestCase):
    """The direct child emitted its result and exited zero; a descendant that
    still holds one inherited pipe must not turn that into a timeout."""

    async def _run(self, held):
        payload = ndjson_payload()
        payload_path = self.tmp / "payload.ndjson"
        payload_path.write_bytes(payload)
        cmd = [sys.executable, "-c", HOLDER_PARENT, held, str(payload_path),
               str(self.pid_path), str(HOLD_SECONDS)]

        started = time.monotonic()
        try:
            stdout, stderr, returncode = await query_runtime.buffered(
                cmd, self.env, CALL_TIMEOUT)
        except asyncio.TimeoutError:
            self.fail(
                f"buffered() timed out although the child exited 0 with a "
                f"complete result; a descendant holding {held} blocked it")
        elapsed = time.monotonic() - started

        self.assertEqual(returncode, 0)
        self.assertEqual(stdout, payload, "stdout must be returned complete")
        self.assertEqual(
            json.loads(stdout.splitlines()[-1])["type"], "result")
        self.assertIn(b"parent-diagnostic\n", stderr)
        self.assertLess(elapsed, CALL_TIMEOUT)
        self.assertTrue(
            await wait_gone(self.recorded_pid()),
            "descendant holding the pipe must be killed with the process group")

    async def test_descendant_holding_stdout_does_not_block_result(self):
        await self._run("stdout")

    async def test_descendant_holding_stderr_does_not_block_result(self):
        await self._run("stderr")


class EarlyStdinCloseTest(QueryRuntimeTestCase):
    """A child that rejects the request before reading stdin breaks the pipe;
    its reported error and exit status must survive that."""

    async def test_error_and_exit_code_survive_broken_stdin_pipe(self):
        error_line = json.dumps({
            "type": "error",
            "error": {"code": "invalid_request", "message": "rejected early"},
        }) + "\n"
        cmd = [sys.executable, "-c", EARLY_CLOSER, error_line]
        # Far larger than any pipe buffer: the write cannot complete, so the
        # writer is guaranteed to observe the closed read end.
        stdin = b"x" * (8 * 1024 * 1024)

        try:
            stdout, stderr, returncode = await query_runtime.buffered(
                cmd, self.env, CALL_TIMEOUT, stdin=stdin)
        except (BrokenPipeError, ConnectionResetError) as exc:
            self.fail(
                f"buffered() raised {type(exc).__name__} instead of returning "
                f"the child's own error output and exit status")

        self.assertEqual(returncode, 3)
        self.assertEqual(stdout, error_line.encode())
        self.assertEqual(json.loads(stdout)["type"], "error")
        self.assertIn(b"fatal: rejected before reading stdin", stderr)


class NoResultTimeoutTest(QueryRuntimeTestCase):
    """A child that is still running and never produced a result keeps the
    existing contract: time out, kill, reap."""

    async def test_running_child_without_result_times_out_and_is_reaped(self):
        cmd = [sys.executable, "-c", NO_RESULT, str(self.pid_path),
               str(HOLD_SECONDS)]

        started = time.monotonic()
        with self.assertRaises(asyncio.TimeoutError):
            await query_runtime.buffered(cmd, self.env, 2.0)
        elapsed = time.monotonic() - started

        self.assertGreaterEqual(elapsed, 2.0)
        self.assertLess(elapsed, 10.0)
        self.assertTrue(self.pid_path.exists(), "child never started")
        self.assertTrue(
            await wait_gone(self.recorded_pid()),
            "timed-out child must be killed and reaped")


class UntilResultTest(QueryRuntimeTestCase):
    """until_result: the caller gets the result line while the child keeps working; the child is reaped later."""

    async def test_returns_on_result_and_reaps_the_child_later(self):
        script = (
            'import os, sys, time\n'
            f'open({str(self.pid_path)!r}, "w").write(str(os.getpid()))\n'
            'print(\'{"type":"start"}\', flush=True)\n'
            'print(\'{"type":"result","text":"ok"}\', flush=True)\n'
            'time.sleep(60)\n'
        )
        old = query_runtime.LINGER_SECONDS
        query_runtime.LINGER_SECONDS = 1
        self.addCleanup(setattr, query_runtime, "LINGER_SECONDS", old)
        started = time.monotonic()
        stdout, _stderr, returncode = await query_runtime.buffered(
            [sys.executable, "-c", script], self.env, CALL_TIMEOUT, until_result=True)
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(returncode, 0)
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"type": "result", "text": "ok"})
        pid = int(self.pid_path.read_text())
        os.kill(pid, 0)  # still running after the caller has its answer
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            await asyncio.sleep(0.1)
        else:
            self.fail("the lingering child was not reaped after LINGER_SECONDS")
        deadline = time.monotonic() + 2
        while query_runtime._lingering and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        self.assertFalse(query_runtime._lingering, "the reaped child still holds a linger slot")

    async def test_at_the_cap_the_caller_waits_for_the_child_to_exit(self):
        script = (
            'import time\n'
            'print(\'{"type":"result","text":"ok"}\', flush=True)\n'
            'time.sleep(1)\n'
        )
        old = query_runtime.MAX_LINGERING
        query_runtime.MAX_LINGERING = 0
        self.addCleanup(setattr, query_runtime, "MAX_LINGERING", old)
        started = time.monotonic()
        stdout, _stderr, returncode = await query_runtime.buffered(
            [sys.executable, "-c", script], self.env, CALL_TIMEOUT, until_result=True)
        self.assertGreaterEqual(time.monotonic() - started, 1)
        self.assertEqual(returncode, 0)
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"type": "result", "text": "ok"})
        self.assertFalse(query_runtime._lingering)

    async def test_at_the_cap_a_timeout_keeps_the_answer_and_reaps_the_child(self):
        script = (
            'import os, time\n'
            f'open({str(self.pid_path)!r}, "w").write(str(os.getpid()))\n'
            'print(\'{"type":"result","text":"ok"}\', flush=True)\n'
            'time.sleep(60)\n'
        )
        old = query_runtime.MAX_LINGERING
        query_runtime.MAX_LINGERING = 0
        self.addCleanup(setattr, query_runtime, "MAX_LINGERING", old)
        stdout, _stderr, returncode = await query_runtime.buffered(
            [sys.executable, "-c", script], self.env, 1.0, until_result=True)
        self.assertEqual(returncode, 0)
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"type": "result", "text": "ok"})
        self.assertTrue(await wait_gone(int(self.pid_path.read_text())), "the child must be killed and reaped")


if __name__ == "__main__":
    unittest.main()


class LineSplitterTest(unittest.TestCase):
    def test_whole_lines_only_across_chunks_and_long_lines_skipped(self):
        seen = []
        feed = query_runtime._line_splitter(seen.append)
        feed(b'{"a": 1}\n{"b"')
        feed(b': 2}\n' + b"x" * (query_runtime.MAX_OBSERVED_LINE_BYTES + 1))
        feed(b'tail of a long line\n{"c": 3}\npartial')
        self.assertEqual(seen, [b'{"a": 1}', b'{"b": 2}', b'{"c": 3}'])

    def test_an_observer_error_never_breaks_the_pump(self):
        def boom(_line):
            raise RuntimeError("observer")
        feed = query_runtime._line_splitter(boom)
        feed(b'{"a": 1}\n{"b": 2}\n')
