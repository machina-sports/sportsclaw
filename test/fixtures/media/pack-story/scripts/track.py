# Writes subject tracks for the source and reports the artifacts it was handed. "sleep" waits that many seconds
# first; "fail" exits 1; mode "twice" writes two subject-tracks artifacts.
import json, os, sys, time
a = sys.argv
doc = json.load(open(a[a.index("--input") + 1]))
out = a[a.index("--out") + 1]
inp = doc["input"]
time.sleep(inp.get("sleep", 0))
if inp.get("fail"):
    sys.exit(1)
names = ["a.json", "b.json"] if inp.get("mode") == "twice" else ["a.json"]
for name in names:
    json.dump({"tracks": [], "sourceSha256": doc["source"]["sha256"]}, open(os.path.join(out, name), "w"))
json.dump({"artifacts": [{"kind": "subject-tracks", "file": name} for name in names], "facts": {"artifacts": doc.get("artifacts")}},
          open(os.path.join(out, "manifest.json"), "w"))
