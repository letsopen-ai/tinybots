"""Composite Blender props + eye engine onto the approved bust. 1024 master -> 512 RGBA."""
import sys, math, numpy as np, cv2
sys.path.insert(0,'/Users/cnie/GitHub/obsidian-redo/scripts')
from PIL import Image
import eyes; from eyes import Eyes, down, SM
RT='/Users/cnie/GitHub/obsidian-redo/'; PR=RT+'masters/props/'
BB=dict(medal=(420,830,630,1024),watch=(670,740,910,1024),loupe=(470,370,1024,1024),laptop=(270,730,760,1024))
def load(p):
    a=cv2.imread(p,cv2.IMREAD_UNCHANGED).astype(np.float32); m=65535. if a.max()>255 else 255.
    n=p.split('/')[-1].split('.')[0].split('_')[0]
    if n in BB and a.shape[0]!=a.shape[1]:
        x0,y0,x1,y1=BB[n]; k=round(a.shape[0]/(y1-y0)); f=np.zeros((1024*k,1024*k,4),np.float32); f[y0*k:y0*k+a.shape[0],x0*k:x0*k+a.shape[1]]=a; a=f
    c,al=a[...,:3][...,::-1]/m,a[...,3]/m
    if al.shape[0]!=1024:
        q=cv2.resize(c*al[...,None],(1024,1024),interpolation=cv2.INTER_AREA); al=cv2.resize(al,(1024,1024),interpolation=cv2.INTER_AREA); c=q/np.maximum(al,1e-5)[...,None]
    return np.clip(c,0,1)*255, al
def over(rgb,p,a): return rgb*(1-a[...,None])+p*a[...,None]
def shadow(rgb,a,dx,dy,blur,k):
    M=np.float32([[1,0,dx],[0,1,dy]]); s=cv2.GaussianBlur(cv2.warpAffine(a,M,(1024,1024)),(0,0),blur); return rgb*(1-k*s)[...,None]
def grounded(rgb,p,a,k=1.):
    rgb=shadow(rgb,a,7,13,15,.62*k); rgb=shadow(rgb,a,2,4,4,.55*k); return over(rgb,p,a)
yy,xx=np.mgrid[0:1024,0:1024].astype(np.float32)
class Comp:
    def __init__(s):
        s.E=Eyes(); s.A=s.E.alpha; s.P={}
        o=s.E.rgb0; Y=cv2.GaussianBlur(o.mean(2),(0,0),.7); sat=cv2.GaussianBlur(o[...,0]-o[...,2],(0,0),.8)
        box=lambda x0,y0,x1,y1:((xx>=x0)&(xx<x1)&(yy>=y0)&(yy<y1))
        # approved hardware that must stay IN FRONT of a new prop, so props hang from the real chain
        ell=((xx-523.5)/12.5)**2+((yy-876)/20.)**2
        s.bail=cv2.GaussianBlur(((ell<1)&box(508,854,540,897)).astype(np.float32),(0,0),.7)*SM((Y-26)/30)
        s.links=SM((sat-22)/22)*np.clip((812-yy)/4,0,1)*box(795,765,850,820)
        m=np.zeros((1024,1024),np.uint8); m[992:,724:800]=1       # approved silver ring would poke out under the watch
        s.fill=cv2.inpaint(np.clip(o,0,255).astype(np.uint8),m,5,cv2.INPAINT_TELEA).astype(np.float32); n=cv2.GaussianBlur(np.random.default_rng(3).standard_normal((1024,1024)).astype(np.float32),(0,0),1.1); s.fill=np.clip(s.fill*.8+n[...,None]*14,0,60); s.stub=cv2.GaussianBlur(m.astype(np.float32),(0,0),1.5)[...,None]
    def hand(s,p,sec):
        """red seconds hand, 8x supersampled vector, with cast shadow; glass highlights and hub stay on top"""
        K=8; x0,y0,n=682,829,195; c=np.array([777-x0,928.2-y0]); a=math.radians(19+6*sec); d=np.array([math.sin(a),-math.cos(a)]); q=np.array([-d[1],d[0]])
        def ras(off):
            pts=np.array([c-d*19-q*1.5,c-d*19+q*1.5,c+d*66+q*.55,c+d*66-q*.55])+off; m=np.zeros((n*K,n*K),np.uint8)
            cv2.fillPoly(m,[np.round(pts*K).astype(np.int32)],255,cv2.LINE_AA); return cv2.resize(m,(n,n),interpolation=cv2.INTER_AREA).astype(np.float32)/255
        sh=cv2.GaussianBlur(ras(np.array([3.2,4.6])),(0,0),1.3); h=ras(np.zeros(2)); R=p[y0:y0+n,x0:x0+n]; o=R.copy()
        gy,gx=np.mgrid[0:n,0:n]; rr=np.hypot(gx-c[0],gy-c[1]); keep=(SM((R.min(-1)-222)/18)*(rr>40)+(rr<5.2)).clip(0,1); hh=(h*(1-keep))[...,None]
        o=o*(1-.42*sh*(1-keep))[...,None]; o=o*(1-hh)+np.array([186,30,24],np.float32)*hh; p=p.copy(); p[y0:y0+n,x0:x0+n]=o; return p
    def front(s,im,src,m): return im*(1-m[...,None])+src*m[...,None]
    def prop(s,n):
        if n not in s.P: s.P[n]=load(PR+n+'.png')
        return s.P[n]
    def done(s,sh=0.,gaze=(0,0),medal='medal',glint=None):
        b=s.E.frame(sh,gaze); p,a=s.prop(medal); g=grounded(b,p,a)
        if glint is not None:   # narrow light band crossing the polished metal only
            t=((xx-523)*.80+(yy-951)*.60)/71; met=a*(.10+.90*SM((p[...,0]-p[...,2]-25)/60))
            g=g+(np.exp(-((t-glint)/.17)**2)*met)[...,None]*np.array([120,112,92],np.float32)
        return s.front(g,b,s.bail), s.A
    def waiting(s,sh=0.,gaze=(24,13),sec=0,watch='watch'):
        b=s.E.frame(sh,gaze); b=b*(1-s.stub)+s.fill*s.stub; p,a=s.prop(watch); p=s.hand(p,sec)
        # keep the approved gold chain's top links; the watch hangs from them, the lower original links sit behind the watch
        return s.front(grounded(b,p,a),b,s.links), s.A
    def working(s,sh=.06,gaze={'L':(3,20),'R':(-3,20)},glow=1.,lap='laptop'):
        b=s.E.frame(sh,gaze); p,a=s.prop(lap)
        top=757.; d=np.clip((top+14-yy),0,None); gx=np.exp(-((xx-512)/232)**4)
        g=glow*gx*np.exp(-d/62)*np.clip((top+4-yy)/10,0,1)
        g=g*SM((yy-430)/120)   # never reaches the cap
        eye=np.maximum.reduce([np.clip((1-e['r'])*113+.5,0,1) for e in s.E.eyes.values()])
        col=np.array([.80,.86,1.],np.float32); lum=b.mean(2)
        b=b+(g*(1-eye)*(lum*1.5+9))[...,None]*col
        rim=np.exp(-np.abs(yy-top+1.5)/2.2)*np.clip((208-np.abs(xx-512))/14,0,1)*glow
        b=b*(1-.93*(np.clip((yy-975)/4,0,1)*np.clip((222-np.abs(xx-512))/3,0,1)))[...,None]   # dark hinge gap
        b=shadow(b,a,0,10,10,.45); b=b+(rim*120)[...,None]*col; return over(b,p,a), s.A
    def searching(s,sh=0.,gaze=(0,0),c=(640,541),r=127.,mag=1.20):
        b=s.E.frame(sh,gaze); p,a=s.prop('loupe')
        b0=b.copy(); dx,dy=xx-c[0],yy-c[1]; q=np.hypot(dx,dy)/r
        k=1/mag+(1.06-1/mag)*np.clip(q,0,1.1)**5       # flat centre magnification, compression at the bevel
        L=cv2.remap(b0,c[0]+dx*k,c[1]+dy*k,cv2.INTER_LANCZOS4); L=np.clip(L,0,255)
        L=L*(1-.38*SM((q-.80)/.22))[...,None]*np.array([.992,.995,.985],np.float32)
        arc=np.exp(-((q-.90)/.022)**2)*SM((np.cos(np.arctan2(dy,dx)-math.radians(-128))-.80)/.15)   # bevel glint, key side
        arc+=.45*np.exp(-((q-.90)/.018)**2)*SM((np.cos(np.arctan2(dy,dx)-math.radians(48))-.88)/.1)
        L=L+(arc*120)[...,None]
        b=shadow(b,a,9,17,13,.55); b=shadow(b,a,3,5,4,.35)
        m=np.clip((1-q)*r+.5,0,1); b=over(b,L,m)
        return over(b,p,a), np.maximum(s.A,a*255)
def dark(r,bg=(29,34,40)):
    a=r[...,3:]/255.; return np.clip(r[...,:3]*a+np.array(bg)*(1-a)+.5,0,255).astype(np.uint8)
if __name__=='__main__':
    C=Comp(); big=[]; S=[]
    R={'working':C.working(),'searching':C.searching(),'waiting':C.waiting(),'done':C.done()}
    for n,(rgb,al) in R.items():
        Image.fromarray(np.dstack([np.clip(rgb+.5,0,255),np.clip(al,0,255)]).astype(np.uint8)).save(RT+f'masters/{n}_1024.png')
        r5=down(rgb,al); Image.fromarray(r5).save(RT+f'proofs/{n}-rest-512.png'); S.append(dark(r5))
        Image.fromarray(dark(np.dstack([np.clip(rgb,0,255),al]))).save(RT+f'proofs/{n}-rest-1024-dark.png')
    sh=np.vstack([np.hstack(S[:2]),np.hstack(S[2:])]); Image.fromarray(sh).save(RT+'proofs/sheet_rest_512.png')
    small=np.hstack([np.array(Image.fromarray(x).resize((96,96),Image.LANCZOS)) for x in S]); Image.fromarray(small).resize((1152,288),Image.NEAREST).save(RT+'proofs/sheet_96px_x3.png')
