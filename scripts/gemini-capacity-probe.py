# Gemini capacity probe (direct Google API only, NOT the AI Gateway). Stdlib only.
# Default: one small call per model, sequential. Every call is billed and counts against quota.
# Env: GOOGLE_GENERATIVE_AI_API_KEY (required, never printed)
#      PROBE_MODELS=a,b (1-4 ids, default SPORTSCLAW_MODEL)  PROBE_CONCURRENCY=1 (1-8)
#      PROBE_REPEAT=50 (1-4000 phrase repeats; 4000 ~ 48k tokens)  PROBE_TIMEOUT_S=60 (5-120, per socket op)
# Output per call: status/hdr=<time to response headers>/done=<time to full body>.
#   ok = HTTP 200 with generated text; 200-empty = HTTP 200 without text (a failure).
# Run where the engine runs (same key and network): python3 - < scripts/gemini-capacity-probe.py
import os,re,sys,json,time,urllib.request,urllib.error,concurrent.futures as cf

def die(msg):
  print("config error: "+msg,file=sys.stderr);sys.exit(2)

def int_env(name,default,lo,hi):
  raw=os.environ.get(name,"").strip() or str(default)
  if not re.fullmatch(r"[0-9]{1,6}",raw): die("%s must be an integer %d-%d"%(name,lo,hi))
  v=int(raw)
  if not lo<=v<=hi: die("%s must be an integer %d-%d"%(name,lo,hi))
  return v

KEY=os.environ.get("GOOGLE_GENERATIVE_AI_API_KEY","").strip()
if not KEY: die("GOOGLE_GENERATIVE_AI_API_KEY is empty")
N=int_env("PROBE_CONCURRENCY",1,1,8)
REPEAT=int_env("PROBE_REPEAT",50,1,4000)
TIMEOUT=int_env("PROBE_TIMEOUT_S",60,5,120)
MODEL_RE=re.compile(r"[a-z0-9][a-z0-9.\-]{0,63}")
MODELS=[m.strip() for m in os.environ.get("PROBE_MODELS",os.environ.get("SPORTSCLAW_MODEL","gemini-flash-latest")).split(",") if m.strip()]
if not 1<=len(MODELS)<=4: die("PROBE_MODELS must list 1-4 models")
for m in MODELS:
  if not MODEL_RE.fullmatch(m): die("model ids may only use a-z 0-9 . - (max 64 chars)")

PHRASE="The quick brown fox reviews last night's box score. "
PROMPT=PHRASE*REPEAT+"\nReply with OK"
BASE="https://generativelanguage.googleapis.com/v1beta/models/"  # fixed; no override
MAX_BODY=1<<20

class NoRedirect(urllib.request.HTTPRedirectHandler):
  def redirect_request(self,*a,**k): return None  # never follow, so the key is never forwarded
OPENER=urllib.request.build_opener(NoRedirect)

def has_text(body):
  try:
    for candidate in json.loads(body).get("candidates") or []:
      for part in candidate["content"].get("parts") or []:
        text = part.get("text")
        if not part.get("thought") and isinstance(text, str) and text.strip():
          return True
  except (ValueError, UnicodeError, AttributeError, KeyError, TypeError):
    return False
  return False

def call(m):
  req=urllib.request.Request(BASE+m+":generateContent",method="POST",
    data=json.dumps({"contents":[{"parts":[{"text":PROMPT}]}],"generationConfig":{"maxOutputTokens":64}}).encode(),
    headers={"Content-Type":"application/json","x-goog-api-key":KEY})
  t=time.monotonic();hdr=None
  try:
    with OPENER.open(req,timeout=TIMEOUT) as x:
      hdr=time.monotonic()-t
      body=x.read(MAX_BODY)
      done=time.monotonic()-t
      if x.status!=200: return ("http%d"%x.status,hdr,done)
      return ("ok" if has_text(body) else "200-empty",hdr,done)
  except urllib.error.HTTPError as e:
    # status only: body, reason text and headers are never printed
    return ("http%d"%e.code,time.monotonic()-t,None)
  except Exception as e:
    return (type(e).__name__,hdr,None)

def fmt(v): return "-" if v is None else "%.1fs"%v

print("start %s concurrency=%d repeat=%d (~%d input chars) timeout=%ds"%(
  time.strftime("%H:%M:%SZ",time.gmtime()),N,REPEAT,len(PROMPT),TIMEOUT),flush=True)
failed = False
for m in MODELS:
  with cf.ThreadPoolExecutor(N) as ex: res=list(ex.map(lambda _:call(m),range(N)))
  failed |= any(status != "ok" for status, _, _ in res)
  hs=[h for _,h,_ in res if h is not None]
  print(m," ".join("%s/hdr=%s/done=%s"%(s,fmt(h),fmt(d)) for s,h,d in res),
    "max_hdr=%s"%fmt(max(hs) if hs else None),flush=True)
print("end",time.strftime("%H:%M:%SZ",time.gmtime()),flush=True)
if failed:
  sys.exit(1)
