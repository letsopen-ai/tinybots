"""Timelines -> 512 RGBA frames -> WebP (A/B/static) + dark GIF. usage: animate.py outlaw <state...>"""
import sys, os, subprocess, json, numpy as np
from multiprocessing import Pool
sys.path.insert(0,'/Users/cnie/GitHub/obsidian-redo/scripts')
from PIL import Image
RT='/Users/cnie/GitHub/obsidian-redo/'; DT=40
BL=[.5,.9,1,1,.86,.62,.36,.15,.04]; SLOW=[.25,.55,.82,.96,1,1,1,1,.93,.80,.62,.44,.27,.14,.06,.02]; WINK=[.4,.82,1,1,1,1,1,1,.88,.66,.4,.18,.05]
class TL:
    """25 fps parameter grid; equal neighbours are merged into one held frame."""
    def __init__(s,ms,**rest): s.n=ms//DT; s.rest=rest; s.v=[dict(rest) for _ in range(s.n)]
    def set(s,k,t0,t1,val):
        for i in range(t0//DT,t1//DT): s.v[i][k]=val
        return s
    def blink(s,t,prof=BL,eye=None,floor=0.):
        for j,x in enumerate(prof):
            i=t//DT+j; b=s.v[i].get('sh',0.); b0=b if not isinstance(b,dict) else b['L']; q=round(b0+(1-b0)*x,4)
            s.v[i]['sh']=q if eye is None else {'L':b0,'R':b0,eye:q}
        return s
    def look(s,t,g,end=None):
        """saccade: two fast in-between frames then hold"""
        i=t//DT; a=s.v[i-1]['gaze']; G=lambda q:q if isinstance(q,dict) else {'L':q,'R':q}; A,B=G(a),G(g)
        mix=lambda f:{k:(round(A[k][0]+(B[k][0]-A[k][0])*f,2),round(A[k][1]+(B[k][1]-A[k][1])*f,2)) for k in 'LR'}
        for j in range(i,(end//DT if end else s.n)): s.v[j]['gaze']=mix(.55) if j==i else mix(.93) if j==i+1 else g
        return s
    def runs(s):
        out=[]
        for v in s.v:
            if out and out[-1][0]==v: out[-1][1]+=DT
            else: out.append([dict(v),DT])
        return out
def W(x,y=20): return {'L':(x+3,y),'R':(x-3,y)}      # reading gaze on the screen, slightly converged
def outlaw():
    T={}
    T['idle-v2']=TL(5200,sh=0.,gaze=(0,0)).blink(1800).blink(1800+360+200)
    t=TL(6000,sh=.06,gaze=W(-6),glow=1.); t.look(640,W(0)).look(1200,W(7)).look(1800,W(-6)).look(2600,W(1)).look(3200,W(8)).look(4000,W(-6)).blink(3960).look(4960,W(-1)).look(5480,W(-6)); t.set('glow',1800,4000,.90); T['working']=t
    t=TL(6400,sh=.06,gaze=W(-6),glow=1.); t.look(700,W(3)).look(1500,(0,0)).set('sh',1480,3560,.03).set('sh',1520,3520,0.).blink(1480).blink(3480).look(3560,W(-6)).look(4400,W(1)).look(5000,W(7)).look(5640,W(-6)); t.set('glow',3560,5640,.92); T['working-v2']=t
    T['searching']=TL(6000,sh=0.,gaze=(0,0)).look(1000,(-24,3)).look(2200,(-12,9)).look(3000,(23,3)).look(4200,(0,0)).blink(4160)
    t=TL(6400,sh=0.,gaze=(0,0)); t.set('sh',800,5200,{'L':.10,'R':0.}).set('sh',840,5160,{'L':.20,'R':0.}).look(1400,(14,10)).look(2600,(-16,9)).look(3800,(6,2)).look(5200,(0,0)); 
    for j,x in enumerate(BL): t.v[5160//DT+j]['sh']=x
    T['searching-v2']=t
    GL=(24,13)
    for n,ev in (('waiting',[(3200,(0,0),1),(11400,None,1),(20200,GL,0),(23400,(0,0),1),(33320,None,1),(42160,GL,0),(44440,(0,0),0),(51520,None,1),(58200,GL,1)]),
                 ('waiting-v2',[(2480,(0,0),0),(7040,None,1),(7560,None,1),(18440,(-20,2),0),(20440,(0,0),1),(30160,GL,0),(33480,(0,0),0),(40240,None,2),(49280,None,1),(57480,GL,1)])):
        t=TL(60000,sh=0.,gaze=GL,sec=0)
        for k in range(60): t.set('sec',k*1000,(k+1)*1000,k)
        for at,g,bl in ev:
            if g is not None: t.look(at+(40 if bl else 0),g)
            if bl: t.blink(at,SLOW if bl==2 else BL)
        T[n]=t
    def glint(t,at):
        for j,x in enumerate(np.linspace(-1.35,1.35,12)): t.v[at//DT+j]['glint']=round(float(x),3)
        return t
    T['done']=glint(TL(5000,sh=0.,gaze=(0,0),glint=None),1200).blink(3200)
    T['done-v2']=glint(TL(5600,sh=0.,gaze=(0,0),glint=None),1640).blink(1000,WINK,'R').blink(4200)
    return T
def build(a):
    pack,name=a; import compose; from compose import Comp,dark; from eyes import down
    C=Comp(); state=name.replace('-v2',''); runs={'outlaw':outlaw}[pack]()[name].runs(); fn=getattr(C,state) if state!='idle' else (lambda sh,gaze:(C.E.frame(sh,gaze),C.A))
    d=f'{RT}masters/frames/{pack}/{name}'; os.makedirs(d,exist_ok=True); o=f'{RT}{pack}/'; os.makedirs(o+'gif',exist_ok=True)
    for f in os.listdir(d): os.remove(d+'/'+f)
    cache={}; args=[]; fr=[]; du=[]
    for i,(v,ms) in enumerate(runs):
        k=json.dumps(v,sort_keys=True)
        if k not in cache:
            r=down(*fn(**v)); cache[k]=(f'{d}/f{i:03d}.png',r); Image.fromarray(r).save(cache[k][0],compress_level=1)
        p,r=cache[k]; args+=['-d',str(ms),p]; fr.append(r); du.append(ms)
    json.dump([dict(v,ms=ms,file=cache[json.dumps(v,sort_keys=True)][0].split('/')[-1]) for v,ms in runs],open(d+'/timeline.json','w'))
    q='94'
    subprocess.run(['img2webp','-loop','0','-kmin','0','-kmax','0','-lossy','-q',q,'-m','6']+args+['-o',o+name+'.webp'],check=True,capture_output=True)
    if '-v2' not in name: subprocess.run(['cwebp','-quiet','-q','94','-m','6','-alpha_q','100',f'{d}/f000.png','-o',o+name+'-static.webp'],check=True)
    rgb=[Image.fromarray(dark(r)) for r in fr]; ref=Image.new('RGB',(1024,512)); ref.paste(rgb[0],(0,0)); ref.paste(rgb[len(rgb)//2],(512,0)); pal=ref.quantize(256,method=Image.Quantize.MEDIANCUT)
    Q=[x.quantize(palette=pal,dither=Image.Dither.NONE) for x in rgb]; Q[0].save(o+f'gif/{name}.gif',save_all=True,append_images=Q[1:],duration=du,loop=0,optimize=False,disposal=1)
    return f"{pack}/{name}: {len(runs)} runs {sum(du)} ms webp {os.path.getsize(o+name+'.webp')} gif {os.path.getsize(o+f'gif/{name}.gif')}"
if __name__=='__main__':
    pack=sys.argv[1]; names=sys.argv[2:] or list({'outlaw':outlaw}[pack]())
    with Pool(4) as P:
        for r in P.imap_unordered(build,[(pack,n) for n in names],chunksize=1): print(r,flush=True)
