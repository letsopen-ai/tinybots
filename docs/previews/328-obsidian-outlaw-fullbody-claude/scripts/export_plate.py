"""Charm-free RGBA plate + check that plate + shadow + charm layer == master."""
import json,numpy as np,cv2; from PIL import Image
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/'
m=np.array(Image.open(R+'art/idle_master.png')); pr=np.array(Image.open(R+'art/idle_plate_rgb.png')); full=np.array(Image.open(R+'art/idle_rgb.png'))
d=(np.abs(pr.astype(int)-full).max(-1)>0); ys,xs=np.where(d); print('charm+shadow region',xs.min(),ys.min(),xs.max(),ys.max(),'min alpha there',m[...,3][d].min())
p=m.copy(); p[...,:3][d]=pr[d]; Image.fromarray(p).save(R+'art/idle_plate.png')
c=np.array(Image.open(R+'art/idle_charm.png')).astype(np.float32); la=c[...,3]/255; s=json.load(open(R+'art/idle_charm.json'))['shadow']
sh=cv2.GaussianBlur(np.roll(la,(s['offset'][1],s['offset'][0]),(0,1)),(0,0),s['sigma'])*s['strength']
o=p[...,:3]*(1-sh[...,None]); o=o*(1-la[...,None])+c[...,:3]*la[...,None]
e=np.abs(o-m[...,:3])[m[...,3]>0]; print('recompose max err',round(float(e.max()),2),'mean',round(float(e.mean()),4))
t=Image.fromarray(m).convert('RGBa').resize((512,512),Image.LANCZOS).convert('RGBA'); s=Image.new('RGB',(1024,512),(29,34,40)); s.paste((246,246,243),(512,0,1024,512)); s.paste(t,(0,0),t); s.paste(t,(512,0),t); s.save(R+'review/idle_512_dark_light.png')
