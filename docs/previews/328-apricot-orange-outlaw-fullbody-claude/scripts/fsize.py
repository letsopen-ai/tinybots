import sys,struct
for p in sys.argv[1:]:
    b=open(p,'rb').read(); i=12; t=0; o=[]
    while i<len(b):
        k,z=b[i:i+4],struct.unpack('<I',b[i+4:i+8])[0]
        if k==b'ANMF': o.append((t//40,z//1024)); t+=int.from_bytes(b[i+20:i+23],'little')
        i+=8+z+(z&1)
    print(p,o)
