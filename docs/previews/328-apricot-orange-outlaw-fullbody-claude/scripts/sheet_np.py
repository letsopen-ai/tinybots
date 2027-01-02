"""sheet_np.py <loop> out t,t,t.. [x0,y0,x1,y1] [k] [cols] [bg]   frames from loops/*.npy"""
import sys
from animlib import *
n,o,T=sys.argv[1:4]; T=[int(x) for x in T.split(',')]; S=np.load(R+f'loops/{n}.npy',mmap_mode='r'); b=[int(x) for x in (sys.argv[4] if len(sys.argv)>4 else '0,0,512,512').split(',')]; k=float(sys.argv[5]) if len(sys.argv)>5 else 1; c=int(sys.argv[6]) if len(sys.argv)>6 else 4
bgs=dict(d=[DARK],l=[LIGHT],b=[DARK,LIGHT])[sys.argv[7] if len(sys.argv)>7 else 'd']; L=[]
for bg in bgs:
    for t in T:
        f=comp8(np.array(S[t]),bg)[b[1]:b[3],b[0]:b[2]]; f=cv2.resize(f,None,fx=k,fy=k,interpolation=cv2.INTER_AREA if k<1 else cv2.INTER_CUBIC); cv2.putText(f,str(t),(4,14),0,.45,(0,200,0),1); L.append(f)
L+= [L[0]*0]*((-len(L))%c); Image.fromarray(np.vstack([np.hstack(L[i:i+c]) for i in range(0,len(L),c)])).save(R+'review/s2/'+o)
