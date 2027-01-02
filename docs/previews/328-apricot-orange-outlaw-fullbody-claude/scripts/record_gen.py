import json,sys,glob,os,shutil,re,datetime
from PIL import Image
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange'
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
