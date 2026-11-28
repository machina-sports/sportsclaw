import json, os, sys
a = sys.argv
inp = json.load(open(a[a.index("--input") + 1]))
out = a[a.index("--out") + 1]
pad = inp["input"].get("padBytes")
open(os.path.join(out, "meta.json"), "w").write(json.dumps({"pad": "x" * pad}) if pad else inp["input"]["body"])
json.dump({"artifacts": [{"kind": "metadata", "file": "meta.json"}], "facts": {}}, open(os.path.join(out, "manifest.json"), "w"))
