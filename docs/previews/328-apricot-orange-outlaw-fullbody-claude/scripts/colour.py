import sys,numpy as np,cv2
from PIL import Image
for f in sys.argv[1:]:
    a=np.array(Image.open(f).convert('RGB')); h=cv2.cvtColor(a,cv2.COLOR_RGB2HSV)
    k=(h[...,0]>5)&(h[...,0]<22)&(h[...,1]>90)&(h[...,2]>90)
    print(f.split('/')[-1],'px',k.sum(),'median RGB',np.median(a[k],0),'p10',np.percentile(a[k],10,0).round(),'p90',np.percentile(a[k],90,0).round(),'bg',a[5,5],a[512,10])
