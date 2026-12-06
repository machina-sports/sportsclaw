# Gemini capacity probe: N parallel ~48k-token calls per model; prints status/latency per call.
# Reads GOOGLE_GENERATIVE_AI_API_KEY (never printed). PROBE_MODELS=a,b,c  PROBE_PARALLEL=4
# Run where the engine runs (same key and network), e.g. inside the relay container: python3 - < scripts/gemini-capacity-probe.py
import os,json,time,urllib.request,urllib.error,concurrent.futures as cf
k=os.environ.get("GOOGLE_GENERATIVE_AI_API_KEY","")
N=int(os.environ.get("PROBE_PARALLEL","4"))
BIG=("The quick brown fox reviews last night's box score. "*4000)
MODELS=[m.strip() for m in os.environ.get("PROBE_MODELS", os.environ.get("SPORTSCLAW_MODEL","gemini-flash-latest")).split(",") if m.strip()]
def g(m,i):
  t=time.time();u="https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent"%m
  r=urllib.request.Request(u,data=json.dumps({"contents":[{"parts":[{"text":BIG+"\nReply with OK"}]}],"generationConfig":{"maxOutputTokens":64}}).encode(),headers={"Content-Type":"application/json","x-goog-api-key":k})
  try:
    with urllib.request.urlopen(r,timeout=90) as x: x.read();return (m,"%d"%x.status,time.time()-t)
  except urllib.error.HTTPError as e: return (m,"%d"%e.code,time.time()-t)
  except Exception as e: return (m,type(e).__name__,time.time()-t)
print("start",time.strftime("%H:%M:%SZ",time.gmtime()),flush=True)
for m in MODELS:
  with cf.ThreadPoolExecutor(N) as ex: res=list(ex.map(lambda i:g(m,i),range(N)))
  print(m," ".join("%s/%.1fs"%(c,d) for _,c,d in res),"max=%.1fs"%max(d for *_,d in res),flush=True)
print("end",time.strftime("%H:%M:%SZ",time.gmtime()),flush=True)
