"""Normal pack timelines -> 512 RGBA frames -> WebP (A/B/static). usage: nanimate.py [names...]   (GIFs: gifs.py normal)"""
import sys,os,subprocess,json,numpy as np
from multiprocessing import Pool
sys.path.insert(0,'/path/to/obsidian-redo/scripts')
from animate import TL,BL,SLOW,WINK,W,RT
from PIL import Image
def glint(t,at):
    for j,x in enumerate(np.linspace(-1.35,1.35,12)): t.v[at//40+j]['glint']=round(float(x),3)
    return t
def timelines():
    T={}; O=(0,0)
    T['idle']=TL(4400,sh=0.,gaze=O).blink(2000)
    T['idle-v2']=TL(6000,sh=0.,gaze=O).look(1400,(-20,3)).look(2800,O).blink(2760).blink(3320)
    t=TL(6000,sh=.06,gaze=W(-6),glow=1.); t.look(640,W(0)).look(1200,W(7)).look(1800,W(-6)).look(2600,W(1)).look(3200,W(8)).look(4000,W(-6)).blink(3960).look(4960,W(-1)).look(5480,W(-6)); t.set('glow',1800,4000,.90); T['working']=t
    t=TL(6400,sh=.06,gaze=W(-6),glow=1.); t.look(700,W(3)).look(1500,O).set('sh',1480,3560,.03).set('sh',1520,3520,0.).blink(1480).blink(3480).look(3560,W(-6)).look(4400,W(1)).look(5000,W(7)).look(5640,W(-6)); t.set('glow',3560,5640,.92); T['working-v2']=t
    T['searching']=TL(6000,sh=0.,gaze=O).look(1000,(-22,3)).look(2200,(-12,9)).look(3000,(22,3)).look(4200,O).blink(4160)
    t=TL(6400,sh=0.,gaze=O); t.set('sh',800,5200,{'L':.10,'R':0.}).set('sh',840,5160,{'L':.20,'R':0.}).look(1400,(14,10)).look(2600,(-16,9)).look(3800,(6,2)).look(5200,O)
    for j,x in enumerate(BL): t.v[5160//40+j]['sh']=x
    T['searching-v2']=t; GL=(24,13)
    for n,ev in (('waiting',[(3200,O,1),(11400,None,1),(20200,GL,0),(23400,O,1),(33320,None,1),(42160,GL,0),(44440,O,0),(51520,None,1),(58200,GL,1)]),
                 ('waiting-v2',[(2480,O,0),(7040,None,1),(7560,None,1),(18440,(-20,2),0),(20440,O,1),(30160,GL,0),(33480,O,0),(40240,None,2),(49280,None,1),(57480,GL,1)])):
        t=TL(60000,sh=0.,gaze=GL,sec=0)
        for k in range(60): t.set('sec',k*1000,(k+1)*1000,k)
        for at,g,bl in ev:
            if g is not None: t.look(at+(40 if bl else 0),g)
            if bl: t.blink(at,SLOW if bl==2 else BL)
        T[n]=t
    T['done']=glint(TL(5000,sh=0.,gaze=O,glint=None),1200).blink(3200)
    T['done-v2']=glint(TL(5600,sh=0.,gaze=O,glint=None),1640).blink(1000,WINK,'R').blink(4200)
    return T
def build(name):
    from ncompose import NComp; C=NComp(); state=name.replace('-v2',''); runs=timelines()[name].runs()
    d=f'{RT}masters/frames/normal/{name}'; os.makedirs(d,exist_ok=True); o=RT+'normal/'
    for f in os.listdir(d): os.remove(d+'/'+f)
    cache={}; args=[]; tl=[]
    for i,(v,ms) in enumerate(runs):
        k=json.dumps(v,sort_keys=True)
        if k not in cache: cache[k]=f'f{i:03d}.png'; Image.fromarray(C.out(*getattr(C,state)(**v))).save(d+'/'+cache[k],compress_level=1)
        args+=['-d',str(ms),d+'/'+cache[k]]; tl.append(dict(v,ms=ms,file=cache[k]))
    json.dump(tl,open(d+'/timeline.json','w'))
    subprocess.run(['img2webp','-loop','0','-kmin','0','-kmax','0','-lossy','-q','94','-m','6']+args+['-o',o+name+'.webp'],check=True,capture_output=True)
    if '-v2' not in name: subprocess.run(['cwebp','-quiet','-q','94','-m','6','-alpha_q','100',d+'/f000.png','-o',o+name+'-static.webp'],check=True)
    return f"{name}: {len(runs)} runs {sum(r[1] for r in runs)} ms {os.path.getsize(o+name+'.webp')} B"
if __name__=='__main__':
    names=sys.argv[1:] or ['waiting','waiting-v2','working','working-v2','searching','searching-v2','done','done-v2','idle','idle-v2']
    with Pool(4) as P:
        for r in P.imap_unordered(build,names,chunksize=1): print(r,flush=True)
