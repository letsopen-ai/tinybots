"""Eye engine: approved v2 lid renderer + gaze shift + lid lift. State rest (gaze 0, lift 0, s 0) is pixel-identical to v2."""
import sys, math, numpy as np, cv2
sys.path.insert(0,'/Users/cnie/GitHub/obsidian-redo/scripts/baseline_ref')
import build_v2 as B
from PIL import Image
N=1024
SM=lambda x:np.clip(x,0,1)**2*(3-2*np.clip(x,0,1))

def fit_circle(x,y):
    A=np.c_[2*x,2*y,np.ones_like(x)]; s=np.linalg.lstsq(A,x*x+y*y,rcond=None)[0]
    return s[0],s[1],math.sqrt(s[2]+s[0]**2+s[1]**2)

class Eyes(B.Renderer):
    def __init__(self, rgb=None, alpha=None, eyes=None, pupil_guess=None):
        if eyes: B.EYES.clear(); B.EYES.update(eyes)
        if rgb is not None: B.load_src=lambda:(rgb.astype(np.float32).copy(),alpha.astype(np.float32).copy())
        super().__init__()
        self.pg=pupil_guess or {'L':(408,524,50),'R':(627,525,50)}
        for k in self.eyes: self._prep(k)
    def _prep(self,k):
        d=self.eyes[k]; o=self.rgb0; Y=o.mean(2); px,py,pr=self.pg[k]
        # subpixel pupil edge by radial scan on the lower arc
        X_,Y_=[],[]
        for th in np.radians(np.arange(8,173,3)):
            rr=np.arange(pr-14,pr+14,.25)
            xs=(px+rr*np.cos(th)).astype(np.float32); ys=(py+rr*np.sin(th)).astype(np.float32)
            v=cv2.remap(Y,xs[None],ys[None],cv2.INTER_LINEAR)[0]; i=np.argmax(v>110)
            if 0<i<len(rr)-1: X_.append(xs[i]);Y_.append(ys[i])
        X_,Y_=np.array(X_,float),np.array(Y_,float); cx,cy,R=fit_circle(X_,Y_)
        for _ in range(3):
            e=np.abs(np.hypot(X_-cx,Y_-cy)-R); m=e<1.2; cx,cy,R=fit_circle(X_[m],Y_[m])
        d['pup']=(cx,cy,R); print(k,'pupil',round(cx,2),round(cy,2),round(R,2),'resid',e[m].max().round(2))
        rp=np.hypot(self.xx-cx,self.yy-cy); u,v,r=d['u'],d['v'],d['r']; rest=d['rest']
        below=self.yy-rest
        # clean sclera: smooth model fitted to non-pupil, non-highlight sclera
        base=(r<0.9)&(below>9)&(rp>R+6)
        def feats(u,v,r):
            return np.stack([np.ones_like(u),u,v,u*u,v*v,u*v,r**4,r**8,r**14,u*r**4,v*r**4],-1)
        M=base.copy()
        for _ in range(5):
            F=feats(u[M],v[M],r[M]); C=np.linalg.lstsq(F,o[M],rcond=None)[0]
            M=base&(np.abs(o.mean(2)-(feats(u,v,r)@C).mean(-1))<5)
        fit=feats(u,v,r)@C
        # above the original lid margin: continue the fitted value at the reference row, scaled by the radial dome falloff
        pr_=np.interp(r,B._R,B._Y).astype(np.float32); cols=np.arange(N); yr=np.clip(np.round(rest[0]*0+rest[500]+13),0,N-1).astype(int)
        ref=fit[yr,cols]; pref=pr_[yr,cols]; up=ref[None]*np.clip(pr_/np.maximum(pref,60)[None],0,1.06)[...,None]
        w=SM((15-below)/10)[...,None]; fit=np.clip(fit*(1-w)+up*w,0,238)
        noise=np.random.default_rng(5).standard_normal((N,N)).astype(np.float32); noise=cv2.GaussianBlur(noise,(0,0),.7); fit=fit+(noise/noise.std()*.6)[...,None]
        # keep original pixels away from pupil / lid groove; feathered fill elsewhere
        keep=np.minimum(SM((rp-R-3)/5),SM((below-5)/6))[...,None]
        edge=SM((r-.9)/.06)[...,None]*SM((below-4)/3)[...,None]
        keep=np.maximum(keep,edge*(rp>R+5)[...,None])
        d['ball']=(o*keep+fit*(1-keep)).astype(np.float32)
        # movable pupil texture, extruded upward under the lid
        p=o.copy(); y0=int(math.ceil(rest[int(cy),int(cx)]))+7
        for x in range(int(cx-R-6),int(cx+R+7)):
            col=o[y0,x].copy(); p[y0-60:y0,x]=col
            if col.mean()>14:   # window reflection: limited, soft-ended extension
                q=np.clip((np.arange(y0-60,y0)-(y0-9))/3.,0,1)[:,None]; p[y0-60:y0,x]=6+(col-6)*q
        yy0=slice(y0-60,y0-1); xx0=slice(int(cx-R-6),int(cx+R+7)); p[yy0,xx0]=cv2.GaussianBlur(p[yy0,xx0],(0,0),sigmaX=2.2,sigmaY=.6)
        ins=rp<R-1.6
        p=np.where(ins[...,None],p,np.minimum(p,8)); d['ptex']=p.astype(np.float32); d['rp']=rp
        # lid-lip corner remnants sticking out of the ellipse (only needed when lid lifts)
        m=((r>0.99)&(r<1.10)&(np.abs(below)<20)).astype(np.uint8)
        d['lipfill']=cv2.inpaint(o.astype(np.uint8),m,4,cv2.INPAINT_TELEA).astype(np.float32); d['lipm']=cv2.GaussianBlur(m.astype(np.float32),(0,0),.8)
    def ball(self,k,gx,gy):
        """eyeball with pupil shifted (px), slight foreshortening toward the rim."""
        d=self.eyes[k]; cx,cy,R=d['pup']; out=d['ball'].copy()
        nx,ny=cx+gx,cy+gy
        e=B.EYES[k]; qx,qy=(nx-e['cx'])/e['rx'],(ny-e['cy'])/e['ry']; q0x,q0y=(cx-e['cx'])/e['rx'],(cy-e['cy'])/e['ry']
        def fs(a,b): return math.sqrt(max(1-min(a*a+b*b,.8),.2))
        k_=fs(qx,qy)/fs(q0x,q0y); th=math.atan2(qy,qx); c,s=math.cos(th),math.sin(th)
        dx,dy=self.xx-nx,self.yy-ny; a=(c*dx+s*dy)/k_; b=-s*dx+c*dy
        lx,ly=c*a-s*b,s*a+c*b; rr=np.hypot(lx,ly)
        t=cv2.remap(d['ptex'],(cx+lx).astype(np.float32),(cy+ly).astype(np.float32),cv2.INTER_CUBIC if (gx or gy) else cv2.INTER_NEAREST)
        rim=np.exp(-((rr-R-2.1)/1.25)**2)*(.55+.45*np.clip(ly/R+.4,0,1))
        out=out*(1-.85*rim[...,None])+np.array([250,250,251],np.float32)*.85*rim[...,None]
        m=np.clip(R-rr+.5,0,1)[...,None]
        return (out*(1-m)+np.clip(t,0,255)*m).astype(np.float32)
    def frame(self,s=0.,gaze=(0,0),lift=0.,base=None):
        """s/lift may be scalar or {'L':,'R':}; gaze (px) scalar pair or dict. base: RGB to draw onto (default approved)."""
        g=lambda v,k:v[k] if isinstance(v,dict) else v
        out=self.rgb0.copy() if base is None else base.copy()
        for k,d in self.eyes.items():
            sk,lk,(gx,gy)=g(s,k),g(lift,k),g(gaze,k); u,r=d['u'],d['r']; ys=self.yy
            moved=bool(gx or gy or lk)
            restm=d['rest']-lk*(1-.3*np.clip(u*u,0,1))
            q=sk*B.CLOSE_AT; bs=(1-q)*restm+q*d['close']
            ce=np.clip((1-r)*113+.5,0,1); ce2=SM(ce); cb=np.clip(.5+bs-ys,0,1); c=(ce2*cb)[...,None]
            if moved:
                orig=self.ball(k,gx,gy)
                if lk>0:
                    lm=d['lipm'][...,None]; out=out*(1-lm)+d['lipfill']*lm
                # approved pixels stay at the rim; the synthetic ball lives strictly inside the ellipse
                w=ce[...,None]; orig=out*(1-w)+orig*w
                crease=1-.62*np.exp(-np.clip(ys-bs,0,None)/2.0)-.10*np.exp(-np.clip(ys-bs,0,None)/9)
                orig=orig*(1-(w[...,0]*(1-cb)*(1-crease))[...,None])
            else: orig=out
            if sk>0:
                sh=1-.34*sk*np.exp(-np.clip(ys-bs,0,None)/3.6); wsh=(1-cb)*ce
                orig=orig*(1-wsh[...,None]*(1-sh[...,None]))
            roll=np.interp(bs-ys,B._ROLL_D,B._ROLL_V).astype(np.float32)
            Y=d['baseY']*d['dirf']*roll+self.grain*(.3+.7*roll)
            tex=np.stack([Y*B.TINT[i]+self.chroma*(.5 if i!=1 else -.15)*roll for i in range(3)],-1)
            out=orig*(1-c)+np.clip(tex,0,255)*c
        return out.astype(np.float32)

def down(rgb,a,n=512):
    a=a.astype(np.float32)/255; p=cv2.resize(rgb*a[...,None],(n,n),interpolation=cv2.INTER_AREA); s=cv2.resize(a,(n,n),interpolation=cv2.INTER_AREA)
    return np.dstack([np.clip(np.clip(p/np.maximum(s[...,None],1e-6),0,255)+.5,0,255),np.clip(s*255+.5,0,255)]).astype(np.uint8)

if __name__=='__main__':
    E=Eyes()
    ref=np.array(Image.open('/Users/cnie/GitHub/outlaw-anim-preview/work/v2/frames512/s000.png'))
    for s,t in ((0,'000'),(.5,'050'),(1,'100')):
        ref=np.array(Image.open(f'/Users/cnie/GitHub/outlaw-anim-preview/work/v2/frames512/s{t}.png'))
        print('s',s,'max diff vs v2',np.abs(down(E.frame(s),E.alpha).astype(int)-ref).max())
    tests=[dict(gaze=(.01,0)),dict(gaze=(-6,20)),dict(gaze=(-30,2)),dict(gaze=(26,0)),dict(lift=30),dict(lift={'L':0,'R':34},gaze=(10,8)),dict(s=.2,gaze=(0,16)),dict(s={'L':0,'R':1})]
    ims=[E.rgba8(E.frame(**t))[405:665,265:765] for t in tests]
    rows=[np.hstack(ims[i:i+2]) for i in range(0,8,2)]; Image.fromarray(np.vstack(rows)[...,:3]).resize((1600,1664),Image.LANCZOS).save('/Users/cnie/GitHub/obsidian-redo/inspect/eyes_test.png')
