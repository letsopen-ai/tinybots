"""Comparison sheet (canonical + new vs old originals), 96 px sheet on light/dark, decoded film strips."""
import numpy as np; from PIL import Image,ImageDraw,ImageFont
RT='/path/to/obsidian-redo/'; WEB='/path/to/tinybot/packages/web/public/assets/'; S=['idle','working','searching','waiting','done']
F=ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf',20); D,L=(29,34,40),(246,246,248)
op=lambda p:Image.open(p).convert('RGBA'); on=lambda im,bg,n:Image.alpha_composite(Image.new('RGBA',im.size,bg+(255,)),im).convert('RGB').resize((n,n),Image.LANCZOS)
can=op(WEB+'avatars/obsidian-black.webp'); new=[op(RT+f'normal/{s}-static.webp') for s in S]; old=[op(WEB+f'bots/obsidian/{s}-static.webp') for s in S]
n=340; W=Image.new('RGB',(6*n,3*(n+30)),(12,13,16)); d=ImageDraw.Draw(W)
for r,(t,ims,bg) in enumerate((('NEW on dark',new,D),('NEW on light',new,L),('OLD original',old,D))):
    for c,im in enumerate([can]+ims): W.paste(on(im,bg,n),(c*n,r*(n+30)+30)); d.text((c*n+8,r*(n+30)+4),'canonical avatar' if c==0 else f'{t}: {S[c-1]}',fill='white',font=F)
W.save(RT+'normal/normal_vs_old_originals.png')
m=Image.new('RGB',(6*116+20,2*116+20),(12,13,16))
for r,bg in enumerate((D,L)):
    m.paste(bg,(0,r*126,m.width,r*126+126))
    for c,im in enumerate([can]+new): m.paste(on(im,bg,96),(c*116+20,r*126+15))
m.save(RT+'normal/normal_96px_dark_light.png')
def strip(n,idx,box=(110,190,410,512)):
    im=Image.open(RT+f'normal/{n}.webp'); q=[]
    for i in idx: im.seek(i); q.append(Image.alpha_composite(Image.new('RGBA',im.size,D+(255,)),im.convert('RGBA')).convert('RGB').crop(box))
    return np.hstack([np.array(x) for x in q])
sets=[('idle-v2',[0,1,3,9,12,20]),('working-v2',[0,4,8,11,16,24]),('searching',[2,4,6,9,12,19]),('searching-v2',[1,3,5,8,13,16]),('waiting',[0,5,9,20,60,124]),('done-v2',[1,3,6,14,20,27])]
for k in (0,3): Image.fromarray(np.vstack([strip(*s) for s in sets[k:k+3]])).save(RT+f'inspect/n/strip{k//3}.png')
