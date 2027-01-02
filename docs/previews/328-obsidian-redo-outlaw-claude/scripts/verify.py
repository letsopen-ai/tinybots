"""Decode every delivered WebP and check structure, loop seam, and that nothing outside the state's allowed region moves."""
import sys,os,re,json,hashlib,subprocess,numpy as np
from multiprocessing import Pool
from PIL import Image,ImageDraw
RT='/Users/cnie/GitHub/obsidian-redo/'; pack=sys.argv[1]; D=RT+pack+'/'
EYE=(134,203,378,332)
ALLOW={'idle':[EYE],'working':[EYE,(100,290,420,405)],'searching':[EYE,(245,195,395,345)],'waiting':[EYE,(330,405,450,512)],'done':[EYE,(215,430,310,512)]}
def dk(a): al=a[...,3:]/255.; return a[...,:3]*al+np.array([29,34,40])*(1-al)
def chk(n):
    p=D+n+'.webp'; st=n.replace('-v2','').replace('-static',''); b=open(p,'rb').read(); im=Image.open(p); nf=getattr(im,'n_frames',1)
    o=subprocess.run(['webpinfo',p],capture_output=True,text=True).stdout; r=dict(file=n+'.webp',bytes=len(b),sha256=hashlib.sha256(b).hexdigest(),size=im.size,frames=nf,ok='No error detected' in o)
    im.seek(0); f0=np.array(im.convert('RGBA')); r['transparent_px']=int((f0[...,3]==0).sum()); r['corner_alpha']=int(f0[0,0,3])
    pn=RT+'masters/frames/%s/%s/f000.png'%(pack,st if st!='idle' else 'idle-v2'); r['mad_vs_master']=round(float(np.abs(dk(f0)-dk(np.array(Image.open(pn)))).mean()),2)
    if nf>1:
        du=[int(x) for x in re.findall(r'^\s+Duration: (\d+)',o,re.M)]; r.update(ms=sum(du),loop=int(re.search(r'Loop count\s*: (\d+)',o).group(1)))
        base=dk(f0); mask=np.ones((512,512),bool)
        for x0,y0,x1,y1 in ALLOW[st]: mask[y0:y1,x0:x1]=False
        out=0; al=True; mot=0; keep=[]
        for i in range(nf):
            im.seek(i); a=np.array(im.convert('RGBA')); d=np.abs(dk(a)-base).max(-1); out=max(out,float(d[mask].max())); mot=max(mot,int((d>8).sum())); al&=bool((a[...,3]==f0[...,3]).all())
        r.update(outside_region_max_diff=round(out,1),peak_px_gt8=mot,alpha_constant=al,seam_px_gt8=int((d>8).sum()),seam_mad=round(float(d.mean()),3))
    return r
if __name__=='__main__':
    N=sorted(f[:-5] for f in os.listdir(D) if f.endswith('.webp'))
    with Pool(4) as P: R=P.map(chk,N,chunksize=1)
    json.dump(R,open(D+'verify.json','w'),indent=1)
    with open(D+'VERIFY.txt','w') as f:
        for r in R: l='  '.join(f'{k}={v if k!="sha256" else v[:12]}' for k,v in r.items()); print(l); f.write(l+'\n')
