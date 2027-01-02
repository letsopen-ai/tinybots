"""Normal pack compositor: canonical bust + leather lids + steel props. 1024 work master -> 512, untouched pixels snapped to the canonical file."""
import sys,math,numpy as np,cv2
sys.path.insert(0,'/path/to/obsidian-redo/scripts')
import compose as K,nbase,neyes; from compose import over,shadow,xx,yy,SM,dark
from eyes import down; from PIL import Image
RT=nbase.RT; PR=RT+'masters/nprops/'
K.BB.update(medal=(320,650,706,1024),watch=(660,730,910,1024))
def hairs(rgb,roots,seed,mask=None):
    """tapered fur strokes laid over a prop edge; colour sampled from the fur at each root. roots: (x,y,angle_deg,len,width,curl)"""
    S=4; x0,y0,x1,y1=[int(v) for v in (min(r[0] for r in roots)-70,min(r[1] for r in roots)-20,max(r[0] for r in roots)+70,max(r[1] for r in roots)+90)]; x0=max(x0,0);y0=max(y0,0);x1=min(x1,1024);y1=min(y1,1024)
    src=cv2.GaussianBlur(rgb,(0,0),1.2); out=rgb.copy(); R=out[y0:y1,x0:x1]; rng=np.random.default_rng(seed)
    for (x,y,a,l,w,c) in roots:
        n=16; t=np.linspace(0,1,n); th=np.radians(a+c*t); px=x+np.cumsum(np.cos(th))*l/n; py=y+np.cumsum(np.sin(th))*l/n
        m=np.zeros(((y1-y0)*S,(x1-x0)*S),np.uint8)
        hw=w*np.clip(np.minimum(t*5+.3,1)*(1-t)**.7,0,1)/2; nx,ny=-np.sin(th),np.cos(th)
        pts=np.r_[np.c_[px+nx*hw,py+ny*hw],np.c_[px-nx*hw,py-ny*hw][::-1]]; cv2.fillPoly(m,[np.round((pts-[x0,y0])*S*16).astype(np.int32)],255,cv2.LINE_AA,4)
        m=cv2.resize(m,(x1-x0,y1-y0),interpolation=cv2.INTER_AREA).astype(np.float32)/255
        patch=src[max(int(y)-9,0):int(y)+5,max(int(x)-7,0):int(x)+8].reshape(-1,3); patch=patch[patch.mean(1)<78] if (patch.mean(1)<78).any() else np.full((1,3),44.)   # never sample the eyeball
        col=np.percentile(patch,rng.uniform(35,92),axis=0)*rng.uniform(.85,1.1)
        sh=np.roll(m,(2,1),(0,1))*.35; R[:]=R*(1-sh[...,None]); R[:]=R*(1-.94*m[...,None])+col*.94*m[...,None]
    return out
class NComp:
    def __init__(s):
        s.E=neyes.make(); s.A=s.E.alpha; s.P={}; s.base=s.E.rgb0; s.c512=nbase.canon(); s.b512=down(s.base,s.A).astype(int)
        g=np.random.default_rng(9)
        s.croots=[]
        for sg in (-1,1):
            for i in range(16):
                d=g.uniform(-8,34); s.croots.append((513+sg*(166-d)+g.uniform(-5,5),672-22+d*.62+g.uniform(-4,8),90+sg*g.uniform(-25,12),g.uniform(34,58),g.uniform(2.2,4.4),sg*g.uniform(-25,25)))
        m=np.zeros((1024,1024),np.uint8); m[984:,736:804]=1      # original ring would peek out as a sliver below the watch
        f=cv2.inpaint(np.clip(s.base,0,255).astype(np.uint8),m,5,cv2.INPAINT_TELEA).astype(np.float32); n=cv2.GaussianBlur(g.standard_normal((1024,1024)).astype(np.float32),(0,0),1.1)
        s.fill=np.clip(f*.7+n[...,None]*16,4,62); s.stub=cv2.GaussianBlur(m.astype(np.float32),(0,0),1.5)[...,None]
    def prop(s,n):
        if n not in s.P:
            c,a=K.load(PR+n+'.png')
            if n=='laptop': c=np.clip(c*(1+.30*np.exp(-(((xx-340)*.6+(yy-770)*.8)/120)**2))[...,None],0,255)   # soft window sheen on the lid
            if n=='medal':    # cord sinks into the fur: bright strands win first, then everything
                lum=cv2.GaussianBlur(s.base.mean(2),(0,0),1.); hp=(lum-cv2.GaussianBlur(lum,(0,0),9))/18; t=(172-np.abs(xx-513))/50
                a=a*np.where(yy<830,SM((t-.25-.55*hp)/.45),1)
            s.P[n]=(c,a)
        return s.P[n]
    def out(s,rgb,A):
        """to 512; pixels this state did not touch come from the canonical file itself"""
        d=down(rgb,A); same=(np.abs(d.astype(int)-s.b512).max(-1)==0); d[same]=s.c512[same]; d[d[...,3]==0]=0; return d
    def idle(s,sh=0.,gaze=(0,0)): return s.E.frame(sh,gaze),s.A
    def working(s,sh=.06,gaze={'L':(3,20),'R':(-3,20)},glow=1.):
        b=s.E.frame(sh,gaze); p,a=s.prop('laptop'); top=757.
        d=np.clip((top+14-yy),0,None); gx=np.exp(-((xx-512)/232)**4); g=glow*gx*np.exp(-d/62)*np.clip((top+4-yy)/10,0,1)*SM((yy-430)/120)
        eye=np.maximum.reduce([np.clip((1-e['r'])*113+.5,0,1) for e in s.E.eyes.values()]); col=np.array([.90,.95,1.],np.float32); lum=b.mean(2)
        b=b+(g*(1-eye)*(lum*.95+4))[...,None]*col
        rim=np.exp(-np.abs(yy-top+1.5)/2.2)*np.clip((208-np.abs(xx-512))/14,0,1)*glow
        b=b*(1-.93*(np.clip((yy-975)/4,0,1)*np.clip((222-np.abs(xx-512))/3,0,1)))[...,None]
        b=shadow(b,a,0,10,12,.55); b=b+(rim*120)[...,None]*col; return over(b,p,a),s.A
    def searching(s,sh=0.,gaze=(0,0),c=(640,541),r=127.,mag=1.20):
        b=s.E.frame(sh,gaze); p,a=s.prop('loupe'); dx,dy=xx-c[0],yy-c[1]; q=np.hypot(dx,dy)/r; k=1/mag+(1.06-1/mag)*np.clip(q,0,1.1)**5
        L=np.clip(cv2.remap(b,c[0]+dx*k,c[1]+dy*k,cv2.INTER_LANCZOS4),0,255)*(1-.38*SM((q-.80)/.22))[...,None]
        arc=np.exp(-((q-.90)/.022)**2)*SM((np.cos(np.arctan2(dy,dx)-math.radians(-128))-.80)/.15)+.45*np.exp(-((q-.90)/.018)**2)*SM((np.cos(np.arctan2(dy,dx)-math.radians(48))-.88)/.1)
        L=L+(arc*120)[...,None]; b=shadow(b,a,9,17,13,.55); b=shadow(b,a,3,5,4,.35); b=over(b,L,np.clip((1-q)*r+.5,0,1)); return over(b,p,a),np.maximum(s.A,a*255)
    def hand(s,p,sec,c=(776,934.7),tilt=19,l=60):
        """steel-blue-black seconds hand, supersampled vector + cast shadow"""
        k=8; x0,y0,n=c[0]-98,int(c[1])-98,196; q0=np.array([c[0]-x0,c[1]-y0]); a=math.radians(tilt+6*sec); d=np.array([math.sin(a),-math.cos(a)]); q=np.array([-d[1],d[0]])
        def ras(o):
            pts=np.array([q0-d*19-q*1.6,q0-d*19+q*1.6,q0+d*l+q*.7,q0+d*l-q*.7])+o; m=np.zeros((n*k,n*k),np.uint8); cv2.fillPoly(m,[np.round(pts*k).astype(np.int32)],255,cv2.LINE_AA); return cv2.resize(m,(n,n),interpolation=cv2.INTER_AREA).astype(np.float32)/255
        p=p.copy(); y1=min(y0+n,1024); h,w=ras(0),cv2.GaussianBlur(ras(np.array([3.,4.4])),(0,0),1.3); h,w=h[:y1-y0],w[:y1-y0]; R=p[y0:y1,x0:x0+n]
        gy,gx=np.mgrid[0:y1-y0,0:n]; keep=(np.hypot(gx-q0[0],gy-q0[1])<5.2); h=h*(1-keep); w=w*(1-keep)
        R[:]=R*(1-.34*w)[...,None]; R[:]=R*(1-h[...,None])+np.array([176,34,28],np.float32)*h[...,None]; return p
    def waiting(s,sh=0.,gaze=(24,13),sec=0):
        b=s.E.frame(sh,gaze); b=b*(1-s.stub)+s.fill*s.stub; p,a=s.prop('watch'); p=s.hand(p,sec); return K.grounded(b,p,a),s.A
    def done(s,sh=0.,gaze=(0,0),glint=None):
        b=s.E.frame(sh,gaze); p,a=s.prop('medal'); g=K.grounded(b,p,a)
        if glint is not None:
            t=((xx-513)*.80+(yy-918)*.60)/94; disc=np.clip(96-np.hypot(xx-513,yy-918),0,1); met=a*disc*(.12+.88*SM((p.mean(-1)-50)/50))
            g=g+(np.exp(-((t-glint)/.17)**2)*met)[...,None]*np.array([104,106,110],np.float32)
        h=hairs(g,s.croots,12); eye=np.maximum.reduce([np.clip((1.02-e['r'])*60,0,1) for e in s.E.eyes.values()])[...,None]
        return h*(1-eye)+g*eye,s.A
if __name__=='__main__':
    C=NComp(); S={n:C.out(*getattr(C,n)()) for n in ('idle','working','searching','waiting','done')}
    for n,r in S.items(): Image.fromarray(r).save(RT+f'inspect/n/{n}.png')
    o=dark(C.c512); L=[o]+[dark(r) for r in S.values()]; Image.fromarray(np.vstack([np.hstack(L[:3]),np.hstack(L[3:])])).save(RT+'inspect/n/sheet.png')
    sm=[np.hstack([np.array(Image.fromarray(dark(r,bg)).resize((96,96),Image.LANCZOS)) for r in [C.c512]+list(S.values())]) for bg in ((29,34,40),(246,246,248))]; Image.fromarray(np.vstack(sm)).resize((1728,576),Image.LANCZOS).save(RT+'inspect/n/s96.png')
