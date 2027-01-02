"""Raw render on flat slate -> straight-RGBA 1024 master.
usage: matte.py <raw.(jpg|png)> <name> <out.png> [key]   (key selects PROPS below)
All components >= MINC px are kept (detached anvil etc.), smaller specks removed.

1. macOS Vision foreground mask gives the silhouette (floor shadow / vignette excluded).
2. Backdrop is not perfectly flat, so a smooth local backdrop B(x,y) is fitted
   (2nd-order polynomial over pixels far outside the subject).
3. Solid core alpha=1. In the boundary band the fur is re-matted from the raw:
   Vision alpha is kept as the coverage estimate but semi-transparent pixels must be
   explainable as a*F+(1-a)*B with F taken from nearby solid subject pixels.
   F is solved by un-matting then pulled to the nearest interior colour where alpha is
   low (un-matting is ill conditioned there) -> no backdrop-coloured fringe on light.
"""
import sys, subprocess, json
import numpy as np, cv2
from PIL import Image
from scipy import ndimage as ndi
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude'
VIS='/Users/cnie/GitHub/outlaw-anim-preview/refs/foreground_mask'
src,name,out=sys.argv[1:4]; key=sys.argv[4] if len(sys.argv)>4 else name
MINC=400
# hard-surface prop boxes x0,y0,x1,y1: backdrop seen through gaps is carved, thin brass that Vision dropped is restored
PROPS=dict(searching=[(118,384,270,478)],waiting=[(186,414,232,484)])
mp=f'{R}/masks/{name}_vision.png'
print(subprocess.run([VIS,src,mp],capture_output=True,text=True,check=True).stdout.strip())
raw=np.array(Image.open(src).convert('RGB')).astype(np.float32); H,W=raw.shape[:2]
assert (H,W)==(1024,1024),(H,W)
m=np.array(Image.open(mp).convert('L')).astype(np.float32)/255
a=np.where(m<=3/255,0,np.where(m>=.985,1,m)).astype(np.float32)
# drop specks, keep every real component
def components(mask,st=None):
    lab,n=ndi.label(mask,st); sz=np.r_[0,ndi.sum(mask,lab,range(1,n+1))]; ok=sz>=MINC
    return ok[lab],int(sz[~ok].sum()),[int(v) for v in sz[ok]]
kept,stray,_=components(a>.02); a[~kept]=0
# local backdrop fit
yy,xx=np.mgrid[0:H,0:W].astype(np.float32); u=xx/W*2-1; v=yy/H*2-1
P=np.stack([np.ones_like(u),u,v,u*u,u*v,v*v],-1)
far=ndi.distance_transform_edt(a<=0)>45
B=np.empty_like(raw)
for c in range(3):
    k,*_=np.linalg.lstsq(P[far],raw[...,c][far],rcond=None); B[...,c]=P@k
# --- edge recovery: Vision's mask is ~4 px soft and drops violet fur wisps.
E=raw-B
vis_a=a.copy()
ss=lambda x,lo,hi:(lambda t:t*t*(3-2*t))(np.clip((x-lo)/(hi-lo),0,1))
# light-emitting / violet rim pixels: brighter than backdrop -> alpha straight from the raw
glow=np.max(np.stack([E[...,0]/(200-B[...,0]),E[...,1]/(200-B[...,1]),E[...,2]/(165-B[...,2])],-1),-1)
glow=np.clip((glow-.035)/(1-.035),0,1)
reach=ndi.distance_transform_edt(a<=.5)<=14           # only close to the subject
glow=np.where(reach,glow,0)
viol=np.clip((E[...,2]-E[...,1])/60,0,1)*reach
rim=ss(cv2.GaussianBlur(viol.astype(np.float32),(0,0),7),.05,.22)   # 1 = violet-rimmed edge, 0 = plain dark fur edge
solid_a=ss(vis_a,.60,.96)                             # violet-rimmed edge: tight Vision core
dark_a=ss(vis_a,.25,.85)                              # dark toes / crotch: trust Vision, slightly tightened
a=np.maximum(glow*(vis_a<.985),solid_a*rim+dark_a*(1-rim)); a=np.where(vis_a>=.985,1,np.clip(a,0,1)).astype(np.float32)
# notches: backdrop enclosed by Vision between violet wisps. Backdrop is bluish slate; fur is neutral black.
Em=np.dstack([cv2.medianBlur(raw[...,c].astype(np.uint8),3) for c in range(3)]).astype(np.float32)-B
dev=np.abs(Em).max(-1); tint=(Em+B)[...,2]-(Em+B)[...,0]
slate=(1-ss(dev,7,13))*ss(tint,4,8)                    # 1 = really backdrop
dsgn=ndi.distance_transform_edt(vis_a>.5)-ndi.distance_transform_edt(vis_a<=.5)
cand=(slate>.5)&(rim>.3)&(dsgn<11)
flood=cand|(a<.35); lb,_=ndi.label(flood); flood=(lb==lb[0,0])&cand
cut=np.clip(cv2.GaussianBlur(flood.astype(np.float32),(0,0),.6)*1.1,0,1)*(dsgn<12)
a=(a*(1-cut)+np.minimum(a,glow)*cut).astype(np.float32)
# gaps: subject pixels Vision cut away between the body and its violet wisps
cl=cv2.morphologyEx((a>.55).astype(np.uint8),cv2.MORPH_CLOSE,cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(9,9)))>0
sm=cv2.GaussianBlur(dsgn.astype(np.float32),(0,0),3); gy,gx=np.gradient(sm); gn=np.hypot(gx,gy)+1e-6
vs=cv2.GaussianBlur(viol.astype(np.float32),(0,0),.8); outw=np.zeros_like(vs)
for k in range(2,8): outw=np.maximum(outw,cv2.remap(vs,(xx-gx/gn*k).astype(np.float32),(yy-gy/gn*k).astype(np.float32),cv2.INTER_LINEAR))
between=(outw>.6)&(ndi.distance_transform_edt(vis_a<.985)<=4)   # touching the body, violet wisp further out
gap=cv2.GaussianBlur((cl&(a<.9)&(slate<.35)&(rim>.3)&((glow>.45)|between)).astype(np.float32),(0,0),.5)
a=np.maximum(a,np.clip(gap*1.2,0,1)*(1-slate)).astype(np.float32)
print('notch px cleared',int(flood.sum()),'gap px filled',int((gap>.5).sum()))
carved=restored=0
for x0,y0,x1,y1 in PROPS.get(key,[]):
    bx=(xx>=x0)&(xx<x1)&(yy>=y0)&(yy<y1)
    l2,n2=ndi.label((slate>.5)&bx); s2=np.r_[0,ndi.sum(l2>0,l2,range(1,n2+1))]; gapz=(s2>=25)[l2]&(l2>0)
    cutp=np.clip(cv2.GaussianBlur(gapz.astype(np.float32),(0,0),.7)*1.15,0,1); carved+=int((gapz&(a>.5)).sum())
    brass=ss(E[...,0]-.5*E[...,2],9,38)*bx*(vis_a<.9); brass*=ndi.distance_transform_edt(vis_a<=.5)<=30
    restored+=int(((brass>.5)&(a<.5)).sum())
    a=np.maximum(a*(1-cutp),brass).astype(np.float32)
if key=='searching':   # lantern: hard-surface matte (colour distance to slate), gaps hand-outlined, art specific to searching03
    poly=lambda pts:cv2.fillPoly(np.zeros((H,W),np.uint8),[np.int32(pts)],1)>0
    LAN=poly([(116,474),(160,474),(160,436),(232,436),(252,470),(272,500),(272,728),(116,728)])
    GAPS=[poly([(155,496),(168,500),(168,530),(158,540),(150,562),(147,600),(150,622),(160,638),(168,650),(158,658),(146,654),(138,640),(138,612),(146,580),(151,540)]),
          poly([(222,500),(236,500),(240,540),(243,580),(246,612),(249,640),(244,654),(226,658),(219,650),(227,640),(237,620),(242,600),(240,570),(232,540),(224,530)])]
    R3=cv2.GaussianBlur(raw,(0,0),.5); wgt=np.float32([1,1,1])
    solidm=(np.abs(R3-B).max(-1)>11)&LAN
    solidm=ndi.binary_fill_holes(ndi.binary_closing(solidm|(LAN&(vis_a>.97)),np.ones((3,3)),iterations=2)); solidm=ndi.binary_opening(solidm,np.ones((3,3)),iterations=2)
    sm_=ss(cv2.GaussianBlur(solidm.astype(np.float32),(0,0),1.5),.35,.75)
    inner=LAN&(yy>=478); a=np.where(inner,sm_,a).astype(np.float32)
    for G in GAPS:
        px=raw[G]; lum_=px.mean(1); blu=px[:,2]-px[:,0]; ref=np.median(px[(blu>3)&(lum_<55)],0)
        d_=np.abs(R3-ref).max(-1); ga=ss(d_,9,26); print('gap ref',ref.round(),'clear px',int((G&(ga<.1)).sum()))
        gz=ndi.binary_opening(G&(ga<.5),np.ones((2,2))); l3,n3=ndi.label(gz); gz=np.r_[False,ndi.sum(gz,l3,range(1,n3+1))>=12][l3]
        near_=ndi.binary_dilation(gz,iterations=1)&G
        a=np.where(near_,np.minimum(a,ga),a).astype(np.float32)
kept,s2,comps=components(a>.05,np.ones((3,3))); stray+=s2; a[ndi.distance_transform_edt(~kept)>1.5]=0
print('prop gap px carved',carved,'brass px restored',restored,'components',comps)
# colour recovery
aa=np.maximum(a,1e-3)[...,None]
un=np.clip((raw-(1-aa)*B)/aa,0,255)
solid=ndi.binary_erosion(a>=.97,iterations=1)
idx=ndi.distance_transform_edt(~solid,return_distances=False,return_indices=True)
near=cv2.GaussianBlur(raw,(0,0),1.0)[idx[0],idx[1]]
t=np.maximum(ss(a,.15,.7),ss(glow,.01,.06))[...,None]  # glow pixels un-matte exactly
F=np.where((a>=.985)[...,None],raw,un*t+near*(1-t))
F[a<=0]=0
rgba=np.dstack([np.clip(F+.5,0,255),np.clip(a*255+.5,0,255)]).astype(np.uint8)
Image.fromarray(rgba).save(out)
bb=Image.fromarray((a>.02).astype(np.uint8)*255).getbbox()
rec=F*a[...,None]+B*(1-a[...,None]); vis=a>.02; edge=vis&(a<.985)
st=dict(src=src,out=out,backdrop_centre=[round(float(x),1) for x in B[512,512]],
 backdrop_corner=[round(float(x),1) for x in B[5,5]],bbox=bb,height_pct=round((bb[3]-bb[1])/10.24,1),
 margins_LTRB=[bb[0],bb[1],W-bb[2],H-bb[3]],opaque_px=int((a>=.985).sum()),edge_px=int(edge.sum()),
 stray_px_removed=stray,components=comps,prop_gap_px_carved=carved,brass_px_restored=restored,recomp_err_all=round(float(np.abs(rec-raw)[vis].mean()),3),recomp_err_edge=round(float(np.abs(rec-raw)[edge].mean()),3),
 holes_px=int((ndi.binary_fill_holes(a>.5)&(a<=.5)).sum()))
json.dump(st,open(f'{R}/logs/matte_{name}.json','w'),indent=1); print(json.dumps(st,indent=1))
