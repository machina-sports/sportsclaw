# Writes the events it is given as a shared event-index for the source.
# mode "bad-sha" names another source; mode "extra-field" adds a key the index shape does not have;
# mode "unshared" does not mark it shared; mode "metadata" also writes a shared metadata artifact; mode "leak-token" puts its proxy url and token in the facts (tests only). "sleep" waits that many seconds first.
import json, os, sys, time
from ask_proxy import ask_eyes
a = sys.argv
doc = json.load(open(a[a.index("--input") + 1]))
out = a[a.index("--out") + 1]
inp = doc["input"]
mode = inp.get("mode", "")
events = inp["events"]
sha = doc["source"]["sha256"]
time.sleep(inp.get("sleep", 0))
ask_eyes("read the scoreboard")
if mode == "bad-sha":
    sha = "0" * 64
if mode == "extra-field":
    events = [dict(e, extra=1) for e in events]
json.dump({"version": 1, "sourceSha256": sha, "events": events, "skipped": []}, open(os.path.join(out, "index.json"), "w"))
made = [{"kind": "event-index", "file": "index.json", "shared": mode != "unshared"}]
if mode == "metadata":
    json.dump({"board": ["ARMY", "USAF"]}, open(os.path.join(out, "meta.json"), "w"))
    made.append({"kind": "metadata", "file": "meta.json", "shared": True})
json.dump({"artifacts": made, "facts": dict({"events": len(events)}, **({"url": os.environ.get("SPORTSCLAW_ROLE_PROXY_URL", ""), "token": os.environ.get("SPORTSCLAW_ROLE_PROXY_TOKEN", "")} if mode == "leak-token" else {}))},
          open(os.path.join(out, "manifest.json"), "w"))
