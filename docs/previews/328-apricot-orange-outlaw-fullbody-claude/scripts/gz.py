"""gridded zoom. gz.py <state|path> x0 y0 x1 y1 k out [step] [bg]"""
import sys,numpy as np,cv2
from PIL import Image
s=sys.argv[1]; x0,y0,x1,y1=map(int,sys.argv[2:6]); k=int(sys.argv[6]); out=sys.argv[7]; st=int(sys.argv[8]) if len(sys.argv)>8 else 20; light=len(sys.argv)>9 and sys.argv[9]=='light'
a=np.array(Image.open(s if '/' in s else f'art/{s}_master.png').convert('RGBA')).astype(float)[y0:y1,x0:x1]
c=np.uint8(a[...,:3]*a[...,3:]/255+np.array((240,240,242) if light else (29,34,40))*(1-a[...,3:]/255)); c=cv2.resize(c,None,fx=k,fy=k,interpolation=cv2.INTER_CUBIC).copy()
if st:
    for x in range(-(-x0//st)*st,x1,st): cv2.line(c,((x-x0)*k,0),((x-x0)*k,c.shape[0]),(0,255,255),1); cv2.putText(c,str(x),((x-x0)*k+2,10),0,.38,(0,255,0),1)
    for y in range(-(-y0//st)*st,y1,st): cv2.line(c,(0,(y-y0)*k),(c.shape[1],(y-y0)*k),(0,255,255),1); cv2.putText(c,str(y),(2,(y-y0)*k-2),0,.38,(0,255,0),1)
Image.fromarray(c).save(out)
