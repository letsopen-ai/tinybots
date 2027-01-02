"""max block error of decoded pack frames against the renderer: finds ghosts / seams. err.py <loop name>..."""
import sys
from animlib import *
from multiprocessing import Pool
def one(n):
    cv2.setNumThreads(1); fr,du,_=decode(R+f'pack/{n.replace("_","-")}.webp'); S=np.load(R+f'loops/{n}.npy',mmap_mode='r'); T=np.cumsum([0]+du[:-1])//40; out=[]
    for i,t in enumerate(T):
        d=comp8(fr[i],DARK).astype(np.float32)-comp8(np.array(S[t]),DARK); b=np.abs(cv2.blur(d,(4,4))).max(-1); y,x=np.unravel_index(b.argmax(),b.shape); out.append((round(float(b.max()),1),int(t),int(x),int(y),round(float(np.abs(d).mean()),2)))
    return n,sorted(out)[::-1][:5],'median of per-frame max',sorted(o[0] for o in out)[len(out)//2]
if __name__=='__main__':
    with Pool(4) as p:
        for r in p.imap(one,sys.argv[1:] or [s+x for s in STATES[1:] for x in ('','_v2')]): print(*r)
