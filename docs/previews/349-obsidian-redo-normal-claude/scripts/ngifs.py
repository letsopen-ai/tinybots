"""Rebuild dark GIF previews from saved 512 frames; one fixed palette per GIF, weighted to eyes + prop, no dither shimmer."""
import sys,os,json,numpy as np; from multiprocessing import Pool; from PIL import Image
RT='/path/to/obsidian-redo/'; pk=sys.argv[1]
PB={'waiting':(340,405,436,512),'done':(190,330,322,512),'working':(140,370,372,512),'searching':(250,195,390,345),'idle':(230,380,420,512)}
def go(n):
    d=RT+f'masters/frames/{pk}/{n}/'; tl=json.load(open(d+'timeline.json')); D=Image.new('RGBA',(512,512),(29,34,40,255)); C={}
    for e in tl:
        if e['file'] not in C: C[e['file']]=Image.alpha_composite(D,Image.open(d+e['file'])).convert('RGB')
    a=C[tl[0]['file']]; R=Image.new('RGB',(512,900)); R.paste(a.resize((384,384)),(0,0)); R.paste(a.crop((134,203,378,332)).resize((488,258)),(0,384)); R.paste(a.crop(PB[n.replace('-v2','')]).resize((260,258)),(0,642))
    if n.startswith('waiting'): R.paste((186,40,32),(260,642,330,760)); R.paste((210,130,100),(330,642,380,700))
    pal=R.quantize(256,method=Image.Quantize.MEDIANCUT,kmeans=3); i0=C[tl[0]['file']].quantize(palette=pal,dither=Image.Dither.NONE).getpixel((0,0)); pp=pal.getpalette(); pp[3*i0:3*i0+3]=[29,34,40]; pal.putpalette(pp)   # exact #1d2228 background
    Q={k:v.quantize(palette=pal,dither=Image.Dither.NONE) for k,v in C.items()}
    for q in Q.values(): i1=q.getpixel((0,0)); z=q.getpalette(); z[3*i1:3*i1+3]=[29,34,40]; q.putpalette(z)
    F=[Q[e['file']] for e in tl]; o=RT+f'{pk}/gif/{n}.gif'; F[0].save(o,save_all=True,append_images=F[1:],duration=[e['ms'] for e in tl],loop=0,optimize=False,disposal=1)
    g=Image.open(o); t=0
    for i in range(g.n_frames): g.seek(i); t+=g.info['duration']
    return f"{n} {os.path.getsize(o)} {t}ms loop={g.info.get('loop')}"
if __name__=='__main__':
    with Pool(4) as P: print('\n'.join(P.map(go,sorted(os.listdir(RT+f'masters/frames/{pk}')),chunksize=1)))
