"""Load one isolated relay and fake CLI per offline contract suite."""
import json
import os
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


class _Response:
    def __init__(self, data, status=200, headers=None):
        self.data = data
        self.status = status
        self.headers = headers or {}


def load_relay(fake_cli, token):
    # The relay binds its entry point and HTTP module at import time.
    directory = tempfile.TemporaryDirectory(prefix="sportsclaw-relay-")
    unittest.addModuleCleanup(directory.cleanup)
    work = directory.name
    os.makedirs(os.path.join(work, "dist"))
    with open(os.path.join(work, "dist", "index.py"), "w", encoding="utf-8") as handle:
        handle.write(fake_cli)
    with open(os.path.join(work, "package.json"), "w", encoding="utf-8") as handle:
        json.dump({"version": "0.0.0-test"}, handle)
    env = patch.dict(os.environ, {
        "SPORTSCLAW_BIN": sys.executable,
        "SPORTSCLAW_ENTRY": os.path.join(work, "dist", "index.py"),
        "AGENTS_API_TOKEN": token,
        "HIGHLIGHTS_JOBS_ROOT": os.path.join(work, "jobs"),
        "HIGHLIGHTS_MEDIA_ROOT": os.path.join(work, "media"),
        "FAKE_LOG": os.path.join(work, "fake.log"),
        "FAKE_STDOUT": os.path.join(work, "fake.out"),
    })
    env.start()
    unittest.addModuleCleanup(env.stop)
    web = types.SimpleNamespace(
        Request=object, Response=_Response, StreamResponse=object, Application=dict,
        json_response=lambda data, status=200, headers=None: _Response(data, status, headers),
        HTTPBadRequest=Exception, run_app=None,
    )
    aiohttp = types.ModuleType("aiohttp")
    aiohttp.web = web
    modules = patch.dict(sys.modules, {"aiohttp": aiohttp})
    modules.start()
    unittest.addModuleCleanup(modules.stop)
    sys.modules.pop("relay_server", None)
    import relay_server
    return relay_server
