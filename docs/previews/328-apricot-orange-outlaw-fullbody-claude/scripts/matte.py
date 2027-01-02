"""Apricot matte: raw on flat slate -> straight RGBA 1024 master + opaque rgb on #1d2228.
usage: matte.py <raw> <state>
1 Vision mask = silhouette prior (ignores floor shadow).  2 quadratic backdrop fit B.
3 warm pixels (fur, gold rim, brass): alpha from colour unmixing against nearby solid colour,
  so wisps outside/inside the soft Vision edge are recovered.  4 dark/neutral edges (leather,
  iron, chrome): tightened Vision alpha.  5 slate showing between tufts is carved (connected to outside).
"""
import sys,subprocess,json,numpy as np,cv2
from PIL import Image
from scipy import ndimage as ndi
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange'
VIS='/Users/cnie/GitHub/outlaw-anim-preview/refs/foreground_mask'
src,name=sys.argv[1:3]; mp=f'{R}/masks/{name}_vision.png'
print(subprocess.run([VIS,src,mp],capture_output=True,text=True,check=True).stdout.strip())
im=Image.open(src).convert('RGB'); assert im.size==(1024,1024),im.size
raw=np.array(im).astype(np.float32); H,W=raw.shape[:2]
ss=lambda x,lo,hi:(lambda t:t*t*(3-2*t))(np.clip((x-lo)/(hi-lo),0,1))
G=lambda x,s:cv2.GaussianBlur(x.astype(np.float32),(0,0),s)
vis=np.array(Image.open(mp).convert('L')).astype(np.float32)/255
yy,xx=np.mgrid[0:H,0:W].astype(np.float32); u=xx/512-1; v=yy/512-1
P=np.stack([np.ones_like(u),u,v,u*u,u*v,v*v],-1)
far=ndi.distance_transform_edt(vis<=.02)>45
B=np.stack([P@np.linalg.lstsq(P[far],raw[...,c][far],rcond=None)[0] for c in range(3)],-1).astype(np.float32)
bgsd=float((raw-B)[far].std())
E=raw-B; E1=np.dstack([G(E[...,c],.6) for c in range(3)])
warm=E1[...,0]-E1[...,2]                       # fur / gold / brass >> 0, slate noise ~0, leather ~+10
inside=ndi.distance_transform_edt(vis>.5); outside=ndi.distance_transform_edt(vis<=.5)
near=outside<=26
core=(vis>=.985)&(inside>6)
idx=ndi.distance_transform_edt(~core,return_distances=False,return_indices=True)
Fc=np.dstack([G(raw[...,c],2.5) for c in range(3)])[idx[0],idx[1]]
den=np.maximum(Fc[...,0]-B[...,0],70)
floor=np.full((H,W),5,np.float32)
if name=='done': floor+=G((xx<300)&(yy<350)&(xx<290),12)*42        # baked soft glow round the fist is re-created procedurally later
acol=np.clip((E[...,0]-floor)/(den*.85-floor),0,1)*ss(warm,8,22)*near
isw=ss(G(ss(warm,10,40),2.0),.08,.35)          # 1 = this edge is fur / gold
adark=ss(vis,.30,.85)
edge=inside<=9
a=np.where(edge|(vis<=.5),np.maximum(acol*isw,0)*isw+adark*(1-isw),1)
a=np.where((vis>=.985)&(inside>9),1,a).astype(np.float32)
# hard dark/neutral surfaces (leather, iron, chrome) with a gold rim: never open a gap between rim and surface
furc=ss(G(ss(Fc[...,0]-Fc[...,2],35,75),3.0),.25,.75); hard=1-furc
ah=np.maximum(acol,adark)
E13=cv2.getStructuringElement(cv2.MORPH_ELLIPSE,(15,15))
cl=ndi.binary_fill_holes(cv2.morphologyEx(((ah>.5)&(hard>.3)).astype(np.uint8),cv2.MORPH_CLOSE,E13)>0)
ah=np.maximum(ah,G(ndi.binary_erosion(cl,iterations=1),.7))
a=(a*furc+ah*hard).astype(np.float32)
# slate notches connected to the outside
tint=G(raw[...,2]-raw[...,0],.8); dev=np.abs(E1).max(-1)
slate=(1-ss(dev,7,14))*ss(tint,3,7)
fl=((slate>.5)&(inside<=30))|(a<.3); lb,_=ndi.label(fl); fl=(lb==lb[0,0])&(slate>.5)&(hard<.4)
a=np.where(G(fl,.5)>.5,np.minimum(a,acol),a).astype(np.float32)
# slate pockets enclosed by fur (armpit)
pk2=(slate>.5)&(inside<=30)&(hard<.3)&(vis<.995); pl,pn=ndi.label(pk2); pz=np.r_[0,ndi.sum(pk2,pl,range(1,pn+1))]; pk2=pk2&(pz>=6)[pl]
a=np.where(G(pk2,.5)>.4,np.minimum(a,acol),a).astype(np.float32)
# hard edges: 1-3 px of backdrop outside the gold rim (soft Vision edge) is not subject
rimz=ndi.binary_dilation(warm>28,iterations=4)
q=(a<.3)|((hard>=.4)&(dev<12)&(tint>1)&rimz); dd=ndi.distance_transform_edt(a>=.3)
lb,_=ndi.label(q); q=(lb==lb[0,0])&(hard>=.4)&(a>=.02)&(dd<=4.5)
a=np.where(q,np.minimum(a,acol),a).astype(np.float32); print('rim fringe px cleared',int(q.sum()))
# antialias ramp outside the gold rim: coverage measured against the rim's own peak brightness
pk=ndi.maximum_filter(E[...,0],size=7); rimn=ndi.binary_dilation(warm>28,iterations=3)
for _ in range(2):
    dd=ndi.distance_transform_edt(a>=.12); rz=(dd>0)&(dd<=2.5)&rimn&(hard>=.4)&(pk>45)
    a=np.where(rz,np.minimum(a,np.clip((E[...,0]-3)/np.maximum(.75*pk,1),0,1)),a).astype(np.float32)
# pinholes between leather and rim
hz=ndi.binary_fill_holes(a>.5)&(a<=.9); hl,hn=ndi.label(ndi.binary_fill_holes(a>.5)&(a<=.5),np.ones((3,3))); hs=np.r_[0,ndi.sum(hl>0,hl,range(1,hn+1))]
hf=(hl>0)&(hs<=90)[hl]&(ndi.maximum_filter(hard,9)>.15); hf=ndi.binary_dilation(hf,iterations=2)&hz; a[hf]=1
# hard-surface props: inside the polygon everything that is not backdrop is solid. art specific (working01, searching01, waiting03)
poly=lambda pts:cv2.fillPoly(np.zeros((H,W),np.uint8),[np.int32(pts)],1)>0
PROP=dict(working=([[(25,660),(165,660),(165,515),(240,515),(242,660),(435,655),(435,770),(375,930),(25,930)],[(236,560),(262,560),(262,612),(236,615)],[(376,580),(394,546),(404,546),(404,592),(376,592)]],False),
 searching=([[(108,770),(108,690),(132,515),(155,436),(174,436),(178,472),(202,474),(228,474),(236,487),(258,494),(270,488),(284,500),(292,540),(304,690),(304,800),(108,800)]],True),
 waiting=([[(125,225),(346,225),(346,284),(328,288),(328,474),(201,474),(201,447),(178,440),(140,442),(140,290),(125,284)],[(128,588),(150,588),(156,562),(178,570),(341,570),(341,642),(128,642)]],True))
if name in PROP:
    pg,enc=PROP[name]; M=np.zeros((H,W),bool)
    for q in pg: M|=poly(q)
    E8=np.dstack([G(E[...,c],.7) for c in range(3)]); S8=E8+B; tn=S8[...,2]-S8[...,0]   # slate is blue (b-r ~ 11) even in contact shade; iron, brass, wood are warm
    E4=np.dstack([G(E[...,c],.45) for c in range(3)]); dY=np.abs(E4@np.float32([.3,.59,.11]))
    bk=(dY<7.5)&(E4[...,0]-E4[...,2]<15)&(E4[...,0]<9)            # raw edges are 1 px crisp: no smoothing, no dilation
    if enc:      # brass: contact shade in the gaps is dark but neutral/blue, shaded brass is clearly warm
        bk=(E4[...,0]<10)&(E4[...,1]<8)&((E4+B)[...,0]-(E4+B)[...,2]<9)
        if name=='searching': bk&=~poly([(183,494),(247,494),(247,582),(183,582)])      # vent holes stay dark metal
    else: bk=ndi.binary_opening(bk,np.ones((3,3)))
    GL=poly([(192,266),(283,266),(302,292),(305,325),(296,345),(176,345),(167,325),(170,292)])|poly([(222,432),(250,432),(272,462),(280,492),(205,486),(205,466)])
    if name=='waiting': bk&=~GL
    l,n=ndi.label(bk); z=np.r_[0,ndi.sum(bk,l,range(1,n+1))]
    bk=(z>=14)[l]&(l>0) if enc else (l==l[0,0])&(l>0)
    sol=~bk if enc else ndi.binary_opening(~bk,np.ones((2,2)))
    if enc: sol&=~((E4[...,0]<14)&~ndi.binary_opening(sol,np.ones((4,4)))); bk=~sol
    if not enc: sol=ndi.binary_fill_holes(sol)
    ap=ss(G(sol,.6),.3,.85)
    if enc:
        ring=sol&ndi.binary_dilation(bk,np.ones((3,3))); pkr=ndi.maximum_filter(E[...,0],5)
        ap=np.where(bk,0,np.where(ring,np.clip(E[...,0]/np.maximum(.7*pkr,12),0,1),1)).astype(np.float32)
    a=np.where(M,ap,a).astype(np.float32); hard=np.where(M,1,hard); print('prop backdrop px',int((bk&M).sum()))
    if name=='waiting':     # clear glass: see-through with the highlights kept, sand / fur behind it solid
        gl=np.max((raw-B)/(250-B),-1); glass=np.clip(np.maximum(gl*1.5,.24),0,1); glass=np.maximum(glass,ss(E8[...,0]-E8[...,2],28,48))
        gm=G(GL&sol,.8); a=(a*(1-gm)+np.minimum(a,glass)*gm).astype(np.float32)
# components
lab,n=ndi.label(a>.06,np.ones((3,3))); sz=np.r_[0,ndi.sum(a>.06,lab,range(1,n+1))]; ok=sz>=400
stray=int(sz[~ok].sum()); keep=ndi.distance_transform_edt(~ok[lab])<=1.5; a[~keep]=0; a[a<.02]=0
# colour
so=a>=.9; i2=ndi.distance_transform_edt(~so,return_distances=False,return_indices=True)
Fe=np.dstack([G(raw[...,c]*so,1.0) for c in range(3)])/np.maximum(G(so,1.0),1e-3)[...,None]; Fc=Fe[i2[0],i2[1]]   # colour of the nearest solid edge (gold rim stays gold)
aa=np.maximum(a,1e-3)[...,None]; un=np.clip((raw-(1-aa)*B)/aa,0,255)
t=ss(a,.12,.55)[...,None]; F=np.where((a>=.985)[...,None],raw,un*t+Fc*(1-t)); lf=np.clip(.88*Fc.mean(-1)/np.maximum(F.mean(-1),1),1,1.9); F=np.where(((a<.985)&(hard<.5))[...,None],np.clip(F*lf[...,None],0,255),F); F[a<=0]=0
rgba=np.dstack([F+.5,a*255+.5]).clip(0,255).astype(np.uint8); Image.fromarray(rgba).save(f'{R}/art/{name}_master.png')
bg=np.float32([29,34,40]); Image.fromarray((F*a[...,None]+bg*(1-a[...,None])+.5).clip(0,255).astype(np.uint8)).save(f'{R}/art/{name}_rgb.png')
bb=Image.fromarray((a>.02).astype(np.uint8)*255).getbbox(); ed=(a>.02)&(a<.985)
rec=F*a[...,None]+B*(1-a[...,None]); err=np.abs(rec-raw)
holes=ndi.binary_fill_holes(a>.5)&(a<=.5)
st=dict(src=src.replace(R+'/',''),bbox=bb,height_pct=round((bb[3]-bb[1])/10.24,1),margins_LTRB=[bb[0],bb[1],W-bb[2],H-bb[3]],
 opaque_px=int((a>=.985).sum()),edge_px=int(ed.sum()),components=[int(s) for s in sz[ok]],stray_px_removed=stray,enclosed_hole_px=int(holes.sum()),
 backdrop=[round(float(x),1) for x in B[512,512]],backdrop_noise_sd=round(bgsd,2),recomp_err_all=round(float(err[a>.02].mean()),3),recomp_err_edge=round(float(err[ed].mean()),3),
 missed_warm_px=int(((warm>25)&(a<.3)&near).sum()))
json.dump(st,open(f'{R}/logs/matte_{name}.json','w'),indent=1); print(json.dumps(st))
