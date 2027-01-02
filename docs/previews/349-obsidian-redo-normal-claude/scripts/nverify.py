"""NORMAL pack. Decode every delivered WebP and check structure, loop seam, and that nothing outside the state's allowed region moves."""
import sys,os,re,json,hashlib,subprocess,numpy as np
from multiprocessing import Pool
from PIL import Image,ImageDraw
RT='/path/to/obsidian-redo/'; pack='normal'; D=RT+pack+'/'
EYE=(134,200,384,332)
ALLOW={'idle':[EYE],'working':[EYE,(100,290,420,405)],'searching':[EYE,(247,195,393,345)],'waiting':[EYE,(340,402,436,512)],'done':[EYE,(207,408,307,512)]}
def dk(a): al=a[...,3:]/255.; return a[...,:3]*al+np.array([29,34,40])*(1-al)
def chk(n):
    p=D+n+'.webp'; st=n.replace('-v2','').replace('-static',''); b=open(p,'rb').read(); im=Image.open(p); nf=getattr(im,'n_frames',1)
    o=subprocess.run(['webpinfo',p],capture_output=True,text=True).stdout; r=dict(file=n+'.webp',bytes=len(b),sha256=hashlib.sha256(b).hexdigest(),size=im.size,frames=nf,ok='No error detected' in o)
    im.seek(0); f0=np.array(im.convert('RGBA')); r['transparent_px']=int((f0[...,3]==0).sum()); r['corner_alpha']=int(f0[0,0,3])
    pn=RT+'masters/frames/%s/%s/f000.png'%(pack,st); r['mad_vs_master']=round(float(np.abs(dk(f0)-dk(np.array(Image.open(pn)))).mean()),2)
    if nf>1:
        du=[int(x) for x in re.findall(r'^\s+Duration: (\d+)',o,re.M)]; r.update(ms=sum(du),loop=int(re.search(r'Loop count\s*: (\d+)',o).group(1)))
        base=dk(f0); mask=np.ones((512,512),bool)
        for x0,y0,x1,y1 in ALLOW[st]: mask[y0:y1,x0:x1]=False
        out=0; al=True; mot=0; keep=[]
        for i in range(nf):
            im.seek(i); a=np.array(im.convert('RGBA')); d=np.abs(dk(a)-base).max(-1); out=max(out,float(d[mask].max())); mot=max(mot,int((d>8).sum())); al&=bool((a[...,3]==f0[...,3]).all())
        r.update(outside_region_max_diff=round(out,1),peak_px_gt8=mot,alpha_constant=al,seam_px_gt8=int((d>8).sum()),seam_mad=round(float(d.mean()),3))
    return r
def rest(st):
    """rest master vs canonical avatar: what each state changed"""
    c=np.array(Image.open('/path/to/tinybot/packages/web/public/assets/avatars/obsidian-black.webp').convert('RGBA')).astype(int); a=np.array(Image.open(RT+f'masters/frames/normal/{st}/f000.png')).astype(int)
    vis=c[...,3]>0; d=np.abs(a-c).max(-1)*((a[...,3]>0)|vis); y,x=np.nonzero(d>0); I=np.array(Image.open(RT+'masters/frames/normal/idle/f000.png')).astype(int); e=np.abs(a-I).max(-1)
    return f"{st:9s} rest master vs canonical avatar (512): identical {100*(d[vis]==0).mean():6.2f}% of character px; ears/forehead y<190 changed px {int((d[:190]>0).sum())}; alpha changed px {int((a[...,3]!=c[...,3]).sum())}; change bbox {(int(x.min()),int(y.min()),int(x.max()),int(y.max()))}; vs idle rest changed px {int((e>0).sum())}"
if __name__=='__main__':
    N=sorted(f[:-5] for f in os.listdir(D) if f.endswith('.webp'))
    with Pool(4) as P: R=P.map(chk,N,chunksize=1)
    json.dump(R,open(D+'verify.json','w'),indent=1)
    with open(D+'VERIFY.txt','w') as f:
        for r in R: l='  '.join(f'{k}={v if k!="sha256" else v[:12]}' for k,v in r.items()); print(l); f.write(l+'\n')
    bad=[r['file'] for r in R if not(r['ok'] and tuple(r['size'])==(512,512) and r['corner_alpha']==0 and (r['frames']==1 or (r['loop']==0 and r['alpha_constant'] and r['outside_region_max_diff']==0)))]
    q=[rest(s) for s in ('idle','working','searching','waiting','done')]; print('\n'.join(q)); open(D+'IDENTITY.txt','w').write('\n'.join(q)+'\n'); print('FILES',len(R),'FAIL',bad)
