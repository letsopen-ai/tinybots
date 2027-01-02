"""sheet.py <state>: review/<state>_dark_light.png (full) and review/<state>_zoom.png (2x edge/face/prop crops). extra args: x,y crops (256px)"""
import sys
from PIL import Image
R='/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange'
s=sys.argv[1]; m=Image.open(f'{R}/art/{s}_master.png')
def on(c): b=Image.new('RGBA',m.size,c+(255,)); b.alpha_composite(m); return b.convert('RGB')
D,L=on((29,34,40)),on((240,240,242))
c=Image.new('RGB',(2048,1024)); c.paste(D,(0,0)); c.paste(L,(1024,0)); c.save(f'{R}/review/{s}_dark_light.png')
pts=[tuple(map(int,a.split(','))) for a in sys.argv[2:]]
if pts:
    n=len(pts); c=Image.new('RGB',(512*n,1024))
    for i,(x,y) in enumerate(pts):
        for j,I in enumerate((D,L)): c.paste(I.crop((x,y,x+256,y+256)).resize((512,512),3),(512*i,512*j))
    c.save(f'{R}/review/{s}_zoom.png')
