"""sheet_dec.py <pack stem> out t,t.. x0,y0,x1,y1 k cols d|l|b   : decoded final WebP frames at 40 ms ticks"""
import sys
from animlib import *
n,o,T,b,k,c,g=sys.argv[1:8]; fr,du,_=decode(R+f'pack/{n}.webp'); b=[int(v) for v in b.split(',')]; L=[]
for bg in dict(d=[DARK],l=[LIGHT],b=[DARK,LIGHT])[g]:
    for t in T.split(','):
        f=comp8(fr[at_ms(du,40*int(t))],bg)[b[1]:b[3],b[0]:b[2]]; f=cv2.resize(f,None,fx=float(k),fy=float(k),interpolation=cv2.INTER_AREA if float(k)<1 else cv2.INTER_CUBIC); cv2.putText(f,t,(4,14),0,.45,(0,200,0),1); L.append(f)
c=int(c); L+=[L[0]*0]*((-len(L))%c); Image.fromarray(np.vstack([np.hstack(L[i:i+c]) for i in range(0,len(L),c)])).save(R+'review/s2/'+o)
