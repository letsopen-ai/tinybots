"""idle_raw.jpg -> charm split + resize (image_edit would not shrink it reliably).
Outputs: art/idle_plate_rgb.png (fur+ring, no charm), art/idle_charm.png (RGBA layer, 1024 canvas),
art/idle_rgb.png (recomposed), art/idle_charm.json (pivot)."""
import json, numpy as np, cv2
from PIL import Image
from scipy import ndimage as ndi
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/'
S=0.62; PIV=(640.5,646.0)          # pivot = bail on ring bottom
raw=np.array(Image.open(R+'raw/idle_raw.jpg').convert('RGB')).astype(np.float32)
H,W=raw.shape[:2]; yy,xx=np.mgrid[0:H,0:W].astype(np.float32); lum=raw.mean(-1)
# --- charm matte: star+loop by brightness, bail by rectangle over the ring
zone=(xx>=600)&(xx<=680)&(yy>=654)&(yy<=745)
seed=(lum>70)&zone; lab,n=ndi.label(seed,np.ones((3,3))); k=1+np.argmax(ndi.sum(seed,lab,range(1,n+1)))
star=ndi.binary_fill_holes(lab==k)
bail=(xx>=637)&(xx<=644)&(yy>=640)&(yy<=665)&(lum>45)
bail=ndi.binary_fill_holes(ndi.binary_closing(bail,iterations=1))
hard=star|bail
ca=np.clip(cv2.GaussianBlur(hard.astype(np.float32),(0,0),.6),0,1)
# --- fur plate: clone belly fur from the left, luminance-matched, feathered
rem=ndi.binary_dilation(ndi.binary_fill_holes(hard),iterations=9)
rem&=(yy>=653)|((xx>=633)&(xx<=648)&(yy>=634))
DX=-88
src=np.roll(raw,-DX,axis=1)
ok=~ndi.binary_dilation(rem,iterations=4)
def low(im,w):
    w=w.astype(np.float32); d=cv2.GaussianBlur(w,(0,0),16)+1e-4
    return cv2.GaussianBlur(im*w[...,None],(0,0),16)/d[...,None]
ringz=(xx>612)&(xx<668)&(yy<656)                       # exclude metal from statistics
g=np.clip((low(raw,ok&~ringz&(lum<90))+2)/(low(src,(src.mean(-1)<90))+2),.6,1.6)
f=cv2.GaussianBlur(rem.astype(np.float32),(0,0),2.0); f=np.clip(f*1.25,0,1); f=np.maximum(f,ndi.binary_erosion(rem,iterations=3))
plate=raw*(1-f[...,None])+src*g*f[...,None]
# --- ring bottom hidden by the bail: interpolate the ring's own profile across the gap
cx,cy,rx,ry=639.7,628.0,21.5,23.0
th=np.arctan2((yy-cy)/ry,(xx-cx)/rx)-np.pi/2; r=np.hypot((xx-cx)/rx,(yy-cy)/ry); LIM=np.radians(25)
def ray(sign):                                         # mean of 4 clean columns just past each side of the gap
    o=0
    for d in (0,2,4,6):
        t=np.pi/2+sign*(LIM+np.radians(d)); o=o+cv2.remap(raw,(cx+rx*r*np.cos(t)).astype(np.float32),(cy+ry*r*np.sin(t)).astype(np.float32),cv2.INTER_LINEAR)
    return o/4
w=np.clip((th+LIM)/(2*LIM),0,1)[...,None]; arc=ray(-1)*(1-w)+ray(1)*w
wa=np.clip((LIM+np.radians(5)-np.abs(th))/np.radians(5),0,1)*np.clip((r-.78)/.05,0,1)*np.clip((1.10-r)/.05,0,1)
plate=plate*(1-wa[...,None])+arc*wa[...,None]
# --- scaled charm layer
M=np.float32([[S,0,PIV[0]*(1-S)],[0,S,PIV[1]*(1-S)]])
pm=np.dstack([raw*ca[...,None],ca*255]); pm=cv2.GaussianBlur(pm,(0,0),.45)
lay=np.clip(cv2.warpAffine(pm,M,(W,H),flags=cv2.INTER_CUBIC),0,255); la=lay[...,3]/255
lrgb=lay[...,:3]/np.maximum(la[...,None],1e-3); lrgb=np.clip(lrgb,0,255); lrgb[la<=0]=0
charm=np.dstack([lrgb,la*255]); Image.fromarray(np.uint8(charm+.5)).save(R+'art/idle_charm.png')
sh=cv2.GaussianBlur(np.roll(la,(4,2),(0,1)),(0,0),3.2)*.6
comp=plate*(1-sh[...,None]); comp=comp*(1-la[...,None])+lrgb*la[...,None]
for n,im in(('idle_plate_rgb',plate),('idle_rgb',comp)): Image.fromarray(np.uint8(np.clip(im,0,255)+.5)).save(R+f'art/{n}.png')
Y,X=np.where(la>.5); sw=int(X[Y>PIV[1]+15].max()-X[Y>PIV[1]+15].min()+1)
json.dump(dict(scale=S,pivot=PIV,bbox=[int(X.min()),int(Y.min()),int(X.max()),int(Y.max())],star_width=sw,chest_star_width=64,ratio=round(sw/64,2),
 shadow=dict(offset=[2,4],sigma=3.2,strength=.6)),open(R+'art/idle_charm.json','w'),indent=1)
print(open(R+'art/idle_charm.json').read())
c=Image.new('RGB',(1600,960))
for i,n in enumerate(('idle_rgb','idle_plate_rgb')): c.paste(Image.open(R+f'art/{n}.png').crop((560,560,720,752)).resize((800,960),3),(i*800,0))
c.save(R+'review/charm_split.png')
