import sys
from PIL import Image
out,*ns=sys.argv[1:]; n=len(ns); c=Image.new('RGB',(1000*min(n,2),1000*((n+1)//2)))
for i,k in enumerate(ns):
    I=Image.open(f'raw/{k}.jpg'); print(k,I.size); c.paste(I.resize((1000,1000),1),(1000*(i%2),1000*(i//2)))
c.save(f'review/{out}.png')
