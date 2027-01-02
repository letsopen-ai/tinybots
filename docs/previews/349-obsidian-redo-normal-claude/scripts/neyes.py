"""Eye engine on the normal avatar: fitted geometry, same leather lids as Outlaw, original fur wisps kept over the rim."""
import sys,json,numpy as np,cv2
sys.path.insert(0,'/path/to/obsidian-redo/scripts')
import nbase,eyes; from eyes import Eyes,down,SM
from PIL import Image
RT=nbase.RT
class NEyes(Eyes):
    def _prep(s,k):
        super()._prep(k); d=s.eyes[k]; w=SM((np.abs(d['u'])-.84)/.05)[...,None]   # keep original lid-corner pixels
        d['ball']=(s.rgb0*w+d['ball']*(1-w)).astype(np.float32)
    def frame(self,s=0.,gaze=(0,0),**kw):
        out=super().frame(s,gaze,**kw)
        for k,d in self.eyes.items():   # soft lash-line shadow that grows as the lid closes, so shut lids read as lids
            q=s[k] if isinstance(s,dict) else s
            if q<=0: continue
            g=q*eyes.B.CLOSE_AT; bs=(1-g)*d['rest']+g*d['close']; e=self.yy-bs; ce=np.clip((1-d['r'])*113+.5,0,1)
            out*=(1-ce*q*(.62*np.exp(-((e-.6)/1.9)**2)+.20*np.exp(-np.clip(e,0,None)/9)*(e>0)))[...,None]
        return out
def make():
    rgb,A=nbase.master(); f=nbase.fit(rgb); E={}
    for k,d in f.items():
        g=list(d['groove']); g[2]-=.9; E[k]=dict(cx=d['cx'],cy=d['cy'],rx=d['rx'],ry=d['ry'],rest=tuple(g))
    return NEyes(rgb,A,E,{'L':(409,527,50),'R':(636,527,50)})
if __name__=='__main__':
    E=make(); dk=lambda r:(r[...,:3]*(r[...,3:]/255.)+np.array([29,34,40])*(1-r[...,3:]/255.)).clip(0,255).astype(np.uint8)
    t=[None,dict(),dict(gaze=(-22,4)),dict(gaze=(22,14)),dict(s=.5),dict(s=1.),dict(s={'L':0,'R':1}),dict(s=.06,gaze={'L':(3,20),'R':(-3,20)})]
    ims=[dk(down(E.rgb0 if q is None else E.frame(**q),E.alpha))[190:340,125:390] for q in t]
    Image.fromarray(np.vstack([np.hstack(ims[i:i+2]) for i in range(0,8,2)])).resize((1590,1800),Image.LANCZOS).save(RT+'inspect/n/eyes.png')
