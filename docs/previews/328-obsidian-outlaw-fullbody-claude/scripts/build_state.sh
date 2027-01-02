#!/bin/zsh
# build_state.sh <state>: charm split -> matte -> plate RGBA (master alpha, charm-free colour) -> verification
R=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude; cd $R; s=$1; P=venv/bin/python
$P scripts/charm_state.py $s && $P scripts/matte.py art/${s}_rgb.png $s art/${s}_master.png && $P - $s <<'PY'
import sys,json,numpy as np,cv2
from PIL import Image
s=sys.argv[1]; L=lambda f:np.array(Image.open(f)).astype(np.float32)
m=L(f'art/{s}_master.png'); p=L(f'art/{s}_plate_rgb.png'); r=L(f'art/{s}_rgb.png'); ch=L(f'art/{s}_charm.png')
d=np.abs(p-r).max(-1)>0; assert (m[d][:,3]==255).all(),'charm area not opaque'
pl=m.copy(); pl[d,:3]=p[d]; Image.fromarray(pl.astype(np.uint8)).save(f'art/{s}_plate.png')
la=ch[...,3]/255; sh=cv2.GaussianBlur(np.roll(la,(4,2),(0,1)),(0,0),3.2)*.6
c=pl[...,:3]*(1-sh[...,None]); c=c*(1-la[...,None])+ch[...,:3]*la[...,None]
print(s,'plate+shadow+charm vs master max err',round(float(np.abs(c-m[...,:3])[m[...,3]>0].max()),2))
def over(im,bg): a=im[...,3:]/255; return np.uint8(im[...,:3]*a+np.array(bg,np.float32)*(1-a))
for n,bg in(('dark',(29,34,40)),('light',(244,244,246))): Image.fromarray(over(m,bg)).save(f'review/s2_{s}_{n}.png')
PY
