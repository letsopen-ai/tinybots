"""Normal Obsidian base: canonical 512 avatar -> 1024 work master whose area-downsample returns the canonical pixels; eye geometry fit."""
import sys,json,math,numpy as np,cv2
from PIL import Image
RT='/path/to/obsidian-redo/'; AV='/path/to/tinybot/packages/web/public/assets/avatars/obsidian-black.webp'
def canon(): return np.array(Image.open(AV).convert('RGBA'))
def up_exact(x,lo,hi,it=40):
    """Lanczos 2x + iterative back-projection, so INTER_AREA(up)==x"""
    u=cv2.resize(x,(1024,1024),interpolation=cv2.INTER_LANCZOS4)
    for _ in range(it):
        e=x-cv2.resize(u,(512,512),interpolation=cv2.INTER_AREA); u=np.clip(u+cv2.resize(e,(1024,1024),interpolation=cv2.INTER_NEAREST if _>it-6 else cv2.INTER_CUBIC),lo,hi)
    return u
def master():
    c=canon().astype(np.float32); a=c[...,3]/255; A=up_exact(a,0,1); P=np.dstack([np.minimum(up_exact(c[...,i]*a,0,255),255*A) for i in range(3)])
    rgb=P/np.maximum(A,1/510)[...,None]; return np.clip(rgb,0,255).astype(np.float32),(A*255).astype(np.float32)
def fit(rgb):
    Y=rgb.mean(2); out={}
    for k,(cx,cy) in dict(L=(388,530),R=(640,530)).items():
        for it in range(4):
            pts=[]
            for t in np.radians(np.arange(0,360,2)):
                rr=np.arange(95,140,.25); v=cv2.remap(Y,(cx+rr*np.cos(t)).astype(np.float32)[None],(cy+rr*np.sin(t)).astype(np.float32)[None],cv2.INTER_LINEAR)[0]
                i=np.nonzero(v<85)[0]
                if len(i) and i[0]>0: pts.append((cx+rr[i[0]]*np.cos(t),cy+rr[i[0]]*np.sin(t)))
            p=np.array(pts); m=np.ones(len(p),bool)
            for _ in range(8):   # axis-aligned ellipse, robust
                x,y=p[m].T; X=(x-cx)/100; Z=(y-cy)/100
                s=np.linalg.lstsq(np.c_[X*X,Z*Z,X,Z],np.ones(len(X)),rcond=None)[0]; x0,y0=-s[2]/2/s[0],-s[3]/2/s[1]; c=1+s[0]*x0**2+s[1]*y0**2
                rx,ry=math.sqrt(c/s[0])*100,math.sqrt(c/s[1])*100; ex,ey=cx+x0*100,cy+y0*100
                r=np.hypot((p[:,0]-ex)/rx,(p[:,1]-ey)/ry)-1; m=np.abs(r)*115<max(1.5,2*np.median(np.abs(r))*115)
            cx,cy=ex,ey
        # groove under the lid lip: darkest row near the margin, away from the pupil
        xs,ys=[],[]
        for x in range(int(cx-rx+14),int(cx+rx-14)):
            col=Y[485:535,x]; i=int(np.argmin(col[5:-5]))+5
            if col[i]<col[i+4]-14: a,b,c_=col[i-1],col[i],col[i+1]; xs.append(x); ys.append(485+i+.5*(a-c_)/(a-2*b+c_+1e-6))
        xs,ys=np.array(xs),np.array(ys); m=np.ones(len(xs),bool)
        for _ in range(6): q=np.polyfit(xs[m],ys[m],2); e=np.abs(np.polyval(q,xs)-ys); m=e<max(.8,2*np.median(e))
        out[k]=dict(cx=float(cx),cy=float(cy),rx=float(rx),ry=float(ry),groove=[float(v) for v in q],n=int(m.sum()),res=float(e[m].max()),inl=int(len(p)))
    return out
if __name__=='__main__':
    from eyes import down
    rgb,A=master(); d=down(rgb,A).astype(int); c=canon().astype(int); op=c[...,3]>20; e=np.abs(d-c).max(-1)
    print('roundtrip max',e[op].max(),'pct>1',(e[op]>1).mean()*100)
    f=fit(rgb); print(json.dumps(f,indent=0))
    o=np.array(Image.open('/path/to/outlaw-anim-preview/refs/obsidian-approved-1024.png'))[...,:3].astype(np.float32); g=fit(o)
    import eyes; 
    for k in 'LR':
        x=np.array([330,390,450]) if k=='L' else np.array([580,640,700]); print(k,'outlaw fitted',{q:g[k][q] for q in('cx','cy','rx','ry')},'approved',eyes.B.EYES[k],'rest-groove',np.polyval(eyes.B.EYES[k]['rest'],x)-np.polyval(g[k]['groove'],x),'normal groove',np.polyval(f[k]['groove'],x))
