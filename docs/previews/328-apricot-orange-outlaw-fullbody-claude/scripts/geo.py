"""geo.py <raw> <out> x0,y0,x1,y1 : gamma-lifted crop scaled to ~1400px with a 20px coordinate grid (labels each 40)"""
import sys,numpy as np
from PIL import Image,ImageDraw
f,o,b=sys.argv[1:]; x0,y0,x1,y1=map(int,b.split(',')); k=min(1400/(x1-x0),1400/(y1-y0))
a=(np.array(Image.open(f).convert('RGB').crop((x0,y0,x1,y1)))/255.)**.5; I=Image.fromarray((a*255).astype('uint8')).resize((int((x1-x0)*k),int((y1-y0)*k)),3); d=ImageDraw.Draw(I)
for x in range(-(-x0//20)*20,x1,20): d.line([((x-x0)*k,0),((x-x0)*k,I.size[1])],fill=(0,255,255) if x%40==0 else (0,110,110)); x%40==0 and d.text(((x-x0)*k+2,2),str(x),fill=(255,255,0))
for y in range(-(-y0//20)*20,y1,20): d.line([(0,(y-y0)*k),(I.size[0],(y-y0)*k)],fill=(0,255,255) if y%40==0 else (0,110,110)); y%40==0 and d.text((2,(y-y0)*k+2),str(y),fill=(255,255,0))
I.save(o)
