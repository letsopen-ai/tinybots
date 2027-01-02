#!/bin/zsh
# usage: gen.sh <name> <ref.png> [<ref2.png> ...]   reads prompts/<name>.txt (the verbatim image prompt)
# One headless Grok CLI call -> exactly one native image_edit; result copied to raw/<name>.jpg
set -u
R=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude
n=$1; shift
mkdir -p $R/gen/$n; cd $R/gen/$n
imgs=$(printf '"%s", ' "$@"); imgs=${imgs%, }
P="Use your native image_edit tool exactly once. Do not use any other generation tool, do not write code, do not edit files. If the tool errors or is unavailable, stop and report the exact error text; do not retry.

image_edit arguments:
- image: [$imgs]
- prompt (verbatim): \"$(cat $R/prompts/$n.txt)\"

When finished report: the saved image's absolute path, the exact tool name and arguments used, and any model id the tool returned."
print -r -- "$P" > $R/prompts/$n.wrapper.txt
t0=$(date +%s)
/Users/cnie/.grok/bin/grok -p "$P" --output-format json --always-approve --no-memory --disable-web-search > $R/logs/gen_$n.json 2> $R/logs/gen_$n.err
rc=$?
$R/venv/bin/python - $n $rc $(( $(date +%s)-t0 )) <<'PY'
import json,sys,glob,os,shutil,re,datetime
from PIL import Image
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude'
n,rc,dt=sys.argv[1:]
rec=dict(name=n,rc=int(rc),seconds=int(dt),finished=datetime.datetime.now().isoformat(timespec='seconds'))
try:
    d=json.load(open(f'{R}/logs/gen_{n}.json'))
    sid=d['sessionId']
    im=sorted(glob.glob(os.path.expanduser(f'~/.grok/sessions/*/{sid}/images/*')))
    rec.update(session=sid,stop=d.get('stopReason'),models=list(d.get('modelUsage',{})),costUSD=d.get('total_cost_usd'),images=im)
    if im:
        ext=os.path.splitext(im[-1])[1]; out=f'{R}/raw/{n}{ext}'; shutil.copy(im[-1],out)
        rec.update(out=out,size=Image.open(out).size)
    else: rec['text']=d.get('text')
except Exception as e: rec['error']=repr(e)
open(f'{R}/logs/generations.jsonl','a').write(json.dumps(rec)+'\n'); print(json.dumps(rec,indent=1))
PY
