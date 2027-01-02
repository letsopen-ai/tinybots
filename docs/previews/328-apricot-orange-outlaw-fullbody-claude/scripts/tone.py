"""tone.py <state>: match FUR colour of an action master to idle (local, deterministic; no generation).
fur mask = orange hue (gold/brass hue excluded) AND strand texture (smooth felt lids excluded). Highlight-safe curve, alpha untouched.
Run once, straight after matte.py (matte.py always rewrites the untoned master)."""
import sys,json,numpy as np,cv2
from PIL import Image
s=sys.argv[1]; G=lambda x,k:cv2.GaussianBlur(x.astype(np.float32),(0,0),k)
ss=lambda x,lo,hi:(lambda t:t*t*(3-2*t))(np.clip((x-lo)/(hi-lo),0,1))
def load(n): return np.array(Image.open(f'art/{n}_master.png')).astype(np.float32)
PB=dict(working=[(0,500,240,1024),(0,655,435,1024),(236,560,322,612)],searching=[(0,474,262,1024),(0,512,306,1024)],waiting=[(126,225,345,640)])
FB=dict(idle=(355,290,725,470),working=(535,262,800,405),searching=(415,255,720,450),waiting=(450,280,765,465),done=(395,265,715,455))
def mask(a,n_):
    f=a[...,:3]; m=f.max(-1); d=np.maximum(m-f.min(-1),1); hue=60*(f[...,1]-f[...,2])/d     # r is max for orange
    w=(f[...,0]>=m)*ss(-hue,-37,-32)*ss(hue,14,19)*ss(d/np.maximum(m,1),.3,.42)*ss(m,40,70)*(a[...,3]>0)
    o=(a[...,3]>250).astype(np.float32); Y=f.mean(-1)*o; n=np.maximum(G(o,3),1e-3); tex=G(np.abs(Y-G(Y,3)/n)*o,4)/np.maximum(G(o,4),1e-3)
    W=np.clip(ss(G(w,2.5),.25,.6)*ss(tex,3.2,5.0),0,1)
    K=lambda n:cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(n,n)); H=np.zeros(W.shape,np.uint8)
    # props: hand boxes; patch / chain / rim: too thin to survive a 29 px opening
    for x0,y0,x1,y1 in PB.get(n_,[]): H[y0:y1,x0:x1]=1
    if n_=='waiting': cv2.circle(H,(152,500),50,0,-1)
    # eyes: convex hull of each smooth lid+globe blob in the face box
    x0,y0,x1,y1=FB[n_]; E=np.zeros_like(H); E[y0:y1,x0:x1]=(W[y0:y1,x0:x1]<.5); E=cv2.morphologyEx(E,cv2.MORPH_OPEN,K(9)); E=cv2.morphologyEx(E,cv2.MORPH_CLOSE,K(21))
    for q in cv2.findContours(E,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_NONE)[0]:
        if cv2.contourArea(q)>4000: cv2.fillPoly(H,[cv2.convexHull(q)],1)
    H=cv2.dilate(H,K(7)); B=((W>.5)&(H==0)).astype(np.uint8); O=cv2.dilate(cv2.morphologyEx(B,cv2.MORPH_OPEN,K(29)),K(15))
    return W*(O>0)*(H==0),w
def med(a,W): k=(W>.9)&(a[...,3]>250); return np.median(a[k][:,:3],0)
I=load('idle'); mi=med(I,mask(I,'idle')[0]); A=load(s); W,w=mask(A,s); ms=med(A,W)
c=(mi/ms-1)/(1-ms/255)*.9; f=A[...,:3]; new=f*(1+c*(1-f/255)); W=G(W,1.2)[...,None]
out=f*(1-W)+new*W; A[...,:3]=np.clip(out,0,255); r=(A+.5).clip(0,255).astype(np.uint8); Image.fromarray(r).save(f'art/{s}_master.png')
al=A[...,3:]/255; Image.fromarray((A[...,:3]*al+np.float32([29,34,40])*(1-al)+.5).clip(0,255).astype(np.uint8)).save(f'art/{s}_rgb.png')
Image.fromarray((W[...,0]*255).astype(np.uint8)).save(f'masks/{s}_fur.png')
st=dict(state=s,idle_fur_median=mi.tolist(),before=ms.tolist(),after=med(A,mask(A,s)[0]).tolist()); json.dump(st,open(f'logs/tone_{s}.json','w')); print(st)
