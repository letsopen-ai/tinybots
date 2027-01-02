"""Per-state charm split for Stage 2 (generalised charm.py). usage: charm_state.py <state>
The Stage 2 charms came out at ~2/3 of the chest star, so S=1 (no resize); the charm is only lifted to its own layer.
Writes art/<s>_plate_rgb.png (ring, no charm), art/<s>_charm.png, art/<s>_rgb.png (plate+shadow+charm), art/<s>_charm.json"""
import sys,json,numpy as np,cv2
from PIL import Image
from scipy import ndimage as ndi
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/'
# ring=(cx,cy,rx,ry) outer; piv=bail on ring bottom; bail=(x0,x1,y0,y1); zone=(x0,x1,y0,y1); dx=fur clone offset
C=dict(
 working=dict(raw='working04',ring=(735.5,575.3,18.5,20.8),piv=(736.,592.),bail=(733,739,586,601),zone=(712,760,599,646),dx=-75),
 searching=dict(raw='searching03',ring=(654.8,619.8,19.7,22.0),piv=(655.,638.),bail=(652,658,631,647),zone=(629,681,644,694),dx=-80),
 waiting=dict(raw='waiting03',ring=(639.8,621.3,21.2,23.5),piv=(641.,641.),bail=(638,644,636,652),zone=(613,668,648,702),dx=-80),
 done=dict(raw='done04',ring=(644.7,619.5,20.5,23.0),piv=(645.5,638.5),bail=(642,649,631,647),zone=(619,671,645,696),dx=-80))
s=sys.argv[1]; c=C[s]
raw=np.array(Image.open(R+f"raw/{c['raw']}.jpg").convert('RGB')).astype(np.float32)
H,W=raw.shape[:2]; yy,xx=np.mgrid[0:H,0:W].astype(np.float32); lum=raw.mean(-1)
box=lambda b:(xx>=b[0])&(xx<=b[1])&(yy>=b[2])&(yy<=b[3])
seed=(lum>70)&box(c['zone']); lab,n=ndi.label(seed,np.ones((3,3))); star=ndi.binary_fill_holes(lab==1+np.argmax(ndi.sum(seed,lab,range(1,n+1))))
bail=ndi.binary_fill_holes(ndi.binary_closing(box(c['bail'])&(lum>45),iterations=1))
hard=star|bail; la=np.clip(cv2.GaussianBlur(hard.astype(np.float32),(0,0),.6),0,1)
cx,cy,rx,ry=c['ring']; px,py=c['piv']
rem=ndi.binary_dilation(hard,iterations=8); rem&=(yy>=cy+ry+1)|((np.abs(xx-px)<=6)&(yy>=py-9))
src=np.roll(raw,-c['dx'],axis=1); ok=~ndi.binary_dilation(rem,iterations=4)
ringz=(np.abs(xx-cx)<rx+6)&(yy<cy+ry+4)&(yy>cy-90)
def low(im,w):
    w=w.astype(np.float32); d=cv2.GaussianBlur(w,(0,0),16)+1e-4; return cv2.GaussianBlur(im*w[...,None],(0,0),16)/d[...,None]
g=np.clip((low(raw,ok&~ringz&(lum<90))+2)/(low(src,src.mean(-1)<90)+2),.6,1.6)
f=np.maximum(np.clip(cv2.GaussianBlur(rem.astype(np.float32),(0,0),2.)*1.25,0,1),ndi.binary_erosion(rem,iterations=3))
plate=raw*(1-f[...,None])+src*g*f[...,None]
# ring bottom behind the bail, interpolated along the ring
th=np.arctan2((yy-cy)/ry,(xx-cx)/rx)-np.pi/2; r=np.hypot((xx-cx)/rx,(yy-cy)/ry); LIM=np.radians(37)
def ray(sg):
    o=0
    for d in (0,2,4,6):
        t=np.pi/2+sg*(LIM+np.radians(d)); o=o+cv2.remap(raw,(cx+rx*r*np.cos(t)).astype(np.float32),(cy+ry*r*np.sin(t)).astype(np.float32),cv2.INTER_LINEAR)
    return o/4
w=np.clip((th+LIM)/(2*LIM),0,1)[...,None]; arc=ray(-1)*(1-w)+ray(1)*w
wa=np.clip((LIM+np.radians(5)-np.abs(th))/np.radians(5),0,1)*np.clip((r-.74)/.05,0,1)*np.clip((1.10-r)/.05,0,1)
plate=plate*(1-wa[...,None])+arc*wa[...,None]
sh=cv2.GaussianBlur(np.roll(la,(4,2),(0,1)),(0,0),3.2)*.6
under=plate*(1-sh[...,None]); A=np.maximum(la,1e-3)[...,None]
lrgb=np.clip((raw-(1-A)*under)/A,0,255)                 # exact un-matte: rest pose reproduces the raw star
i=ndi.distance_transform_edt(~(la>.9),return_distances=False,return_indices=True); m=(la>0)&(la<.35); lrgb[m]=raw[i[0],i[1]][m]; lrgb[la<=0]=0
Image.fromarray(np.uint8(np.dstack([lrgb,la*255])+.5)).save(R+f'art/{s}_charm.png')
comp=plate*(1-sh[...,None]); comp=comp*(1-la[...,None])+lrgb*la[...,None]
for n,im in((f'{s}_plate_rgb',plate),(f'{s}_rgb',comp)): Image.fromarray(np.uint8(np.clip(im,0,255)+.5)).save(R+f'art/{n}.png')
Y,X=np.where(star); 
json.dump(dict(raw=c['raw'],scale=1,pivot=c['piv'],ring=c['ring'],bbox=[int(v) for v in (X.min(),np.where(bail)[0].min(),X.max(),Y.max())],star_width=int(X.max()-X.min()+1),
 shadow=dict(offset=[2,4],sigma=3.2,strength=.6)),open(R+f'art/{s}_charm.json','w'),indent=1)
x0,y0=int(cx)-45,int(cy)-45; o=Image.new('RGB',(1350,650))
for k,im in enumerate((raw,plate,comp)):
    o.paste(Image.fromarray(np.uint8(np.clip(im,0,255))).crop((x0,y0,x0+90,y0+130)).resize((450,650),3).point(lambda v:int(255*(v/255)**.65)),(k*450,0))
o.save(R+f'review/s2_charm_{s}.png'); print(s,open(R+f'art/{s}_charm.json').read().replace('\n',''))
