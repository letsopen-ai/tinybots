import numpy as np
from PIL import Image,ImageDraw
import cv2
S=['idle','working','searching','waiting','done']; M={s:Image.open(f'art/{s}_master.png') for s in S}; bust=Image.open('refs/apricot-orange-bust-512.png').convert('RGBA')
D=(29,34,40);L=(240,240,242)
def on(m,c): b=Image.new('RGBA',m.size,c+(255,)); b.alpha_composite(m); return b.convert('RGB')
# bust vs idle, heads at the same scale (cap+face crop of idle)
c=Image.new('RGB',(1600,1600)); hd=M['idle'].crop((130,25,905,800)).resize((800,800),1); b8=bust.resize((800,800),3)
for j,bg in enumerate((D,L)): c.paste(on(b8,bg),(0,800*j)); c.paste(on(hd,bg),(800,800*j))
c.save('review/bust_vs_idle.png')
c=Image.new('RGB',(2500,1000))
for i,s in enumerate(S):
    for j,bg in enumerate((D,L)): c.paste(on(M[s],bg).resize((500,500),1),(500*i,500*j))
c.save('review/all_states.png')
F=dict(idle=(330,270,750,510),working=(500,240,820,440),searching=(390,240,740,490),waiting=(430,260,760,490),done=(390,260,730,470))
c=Image.new('RGB',(1800,900))
for i,(s,b) in enumerate([('bust',(160,190,410,345))]+list(F.items())):
    m=bust if s=='bust' else M[s]; I=on(m,D).crop(b); k=min(600/I.width,450/I.height); c.paste(I.resize((int(I.width*k),int(I.height*k)),3),(600*(i%3),450*(i//3)))
c.save('review/faces.png')
c=Image.new('RGB',(5*128,2*128+2*64))
for i,s in enumerate(S):
    for j,bg in enumerate((D,L)): c.paste(on(M[s].resize((96,96),1),bg),(i*128+16,j*128+16)); c.paste(on(M[s].resize((64,64),1),bg),(i*128+32,256+64*j))
c.resize((1280,768),0).save('review/small_sizes.png')
def med(im):
    a=np.array(im.convert('RGBA')); k=a[...,3]>250; h=cv2.cvtColor(a[...,:3].copy(),cv2.COLOR_RGB2HSV); k&=(h[...,0]>5)&(h[...,0]<22)&(h[...,1]>90)&(h[...,2]>90); return np.median(a[k][:,:3],0).astype(int).tolist()
print('fur median bust',med(bust),{s:med(M[s]) for s in S}); print('bust face-only',med(bust.crop((60,190,470,400))),'idle face-only',med(M['idle'].crop((230,290,820,560))))
for s in S:
    a=np.array(M[s]); print(s,a.shape,a.dtype,'border alpha max',max(a[0,:,3].max(),a[-1,:,3].max(),a[:,0,3].max(),a[:,-1,3].max()))
