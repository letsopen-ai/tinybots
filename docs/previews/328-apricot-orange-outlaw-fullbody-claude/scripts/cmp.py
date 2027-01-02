import sys,numpy as np,cv2
from PIL import Image
s=sys.argv[1];x0,y0,x1,y1=map(int,sys.argv[2:6]);k=int(sys.argv[6])
def c(f,bg):
    a=np.array(Image.open(f)).astype(float)[y0:y1,x0:x1]; c=np.uint8(a[...,:3]*a[...,3:]/255+np.array(bg)*(1-a[...,3:]/255)); return cv2.resize(c,None,fx=k,fy=k,interpolation=cv2.INTER_CUBIC)
Image.fromarray(np.vstack([np.hstack([c(f'art/{s}_{n}.png',b) for n in ('master','plate')]) for b in ((240,240,242),(29,34,40))])).save(f'review/s2/cmp_{s}.png')
