"""Encode loops/<searching|waiting>[_v2].npy or <state>_static -> pack/. usage: encode_s5.py <name> [q]
First frame and the frame after the eyes re-open stay on screen for seconds, so they are coded at q82; the small live region at q."""
import json, sys
from animlib import *
from blockwebp import write
n = sys.argv[1]; s = n.split('_')[0]
if n.endswith('static'): r = dict(bytes=encode_static(np.array(np.load(R + f'loops/{s}.npy', mmap_mode='r')[0]), R + f'pack/{s}-static.webp'))
else:
    q = int(sys.argv[2]) if len(sys.argv) > 2 else dict(searching=50, waiting=60)[s]; S = np.load(R + f'loops/{n}.npy', mmap_mode='r'); CFG = __import__('loop_' + s).CFG[n]; lid = CFG['lids']
    F = [np.array(f) for f in S]; A0 = F[0][..., 3]; A0[A0 >= 250] = 255                  # near-opaque edge pixels must be replaceable by blending
    if s == 'waiting':                                       # see-through bulb: its static, noisy alpha would be coded losslessly in every frame -> smooth it to a few levels (at most ~10/255 change)
        b = (slice(170, 300), slice(88, 152)); q0 = A0[b]; m3 = cv2.medianBlur(q0, 3); sm = np.where((q0 > 8) & (q0 < 244), np.round(m3 / 20.) * 20, q0); A0[b] = np.clip(sm, 0, 255)
    for i, f in enumerate(F):                                # only pixels that really received light (escaping ember) get new, coarser alpha; all body edges stay frame 0
        new = np.abs(f[..., 3].astype(int) - A0) > (5 if s == 'waiting' else 2); qa = quant_alpha(f, 9 if s == 'waiting' else 20, 2)     # waiting: thread over see-through glass changes alpha in both directions
        if not new.any(): f[..., 3] = A0; continue
        g = f.copy(); g[..., 3] = A0; g[new] = qa[new]; F[i] = g
    thr = np.full((512, 512), 9. if s == 'searching' else 5.); R_ = lambda x0, y0, x1, y1: (lambda a, b: (slice(int(a[1]), int(b[1]) + 1), slice(int(a[0]), int(b[0]) + 1)))(final_xy(s, x0, y0), final_xy(s, x1, y1)); thr[R_(*dict(searching=(77, 293, 136, 353), waiting=(86, 168, 152, 302))[s])] = 2.5     # prop tight, fur spill coarser
    qs = [82 if t == 0 or (t - 1 in lid and t not in lid) else max(q, 72) if t in lid else q for t in range(len(F))]; b = write(F, [40] * len(F), R + 'pack/' + n.replace('_', '-') + '.webp', qs, thr)
    r = dict(bytes=b, frames=len(F), total_ms=40 * len(F), q_first=82, q_rest=q)
json.dump(r, open(R + f'logs/loops_{n}.json', 'w'), indent=1); print(n, r)
