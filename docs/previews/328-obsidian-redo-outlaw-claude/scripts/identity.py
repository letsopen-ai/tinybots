import numpy as np; from PIL import Image
R='/Users/cnie/GitHub/obsidian-redo/'; b=np.array(Image.open('/Users/cnie/GitHub/outlaw-anim-preview/work/v2/frames512/s000.png')).astype(int); op=b[...,3]>0; out=[]
for s in ('idle-v2','working','searching','waiting','done'):
    a=np.array(Image.open(R+f'masters/frames/outlaw/{s}/f000.png')).astype(int); d=np.abs(a-b).max(-1); y,x=np.nonzero(d>0)
    out.append(f"{s:9s} rest master vs approved v2 rest (512): identical {100*(d[op]==0).mean():6.2f}% of character px; cap/ears/brow (y<200) changed px {int((d[:200]>0).sum())}; alpha changed px {int((a[...,3]!=b[...,3]).sum())}; change bbox {(int(x.min()),int(y.min()),int(x.max()),int(y.max())) if len(x) else None}")
print('\n'.join(out)); open(R+'outlaw/IDENTITY.txt','w').write('\n'.join(out)+'\n')
