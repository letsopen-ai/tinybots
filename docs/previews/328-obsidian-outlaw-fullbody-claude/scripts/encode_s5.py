"""Encode loops/<searching|waiting>[_v2].npy or <state>_static -> pack/. usage: encode_s5.py <name> [q]
First frame and the frame after the eyes re-open stay on screen for seconds, so they are coded at q82; the small live region at q."""
import json, sys
from animlib import *
from blockwebp import write
n = sys.argv[1]; s = n.split('_')[0]
if n.endswith('static'): r = dict(bytes=encode_static(np.array(np.load(R + f'loops/{s}.npy', mmap_mode='r')[0]), R + f'pack/{s}-static.webp'))
else:
    q = int(sys.argv[2]) if len(sys.argv) > 2 else dict(searching=68, waiting=74)[s]; S = np.load(R + f'loops/{n}.npy', mmap_mode='r'); CFG = __import__('loop_' + s).CFG[n]; lid = CFG['lids']
    F = [np.array(f) for f in S]; A0 = F[0][..., 3]; A0[A0 >= 250] = 255                  # near-opaque edge pixels must be replaceable by blending
    for i, f in enumerate(F):                                # only pixels that really received light (escaping ember) get new, coarser alpha; all body edges stay frame 0
        new = f[..., 3].astype(int) - A0 > 2; qa = quant_alpha(f, 20, 2)
        if not new.any(): f[..., 3] = A0; continue
        g = f.copy(); g[..., 3] = A0; g[new] = qa[new]; F[i] = g
    thr = np.full((512, 512), 5.); R_ = lambda x0, y0, x1, y1: (lambda a, b: (slice(int(a[1]), int(b[1]) + 1), slice(int(a[0]), int(b[0]) + 1)))(final_xy(s, x0, y0), final_xy(s, x1, y1)); thr[R_(60, 255, 131, 329)] = 2.5; thr[R_(92, 195, 183, 319)] = 2.5     # prop tight, fur spill coarser
    qs = [82 if t == 0 or (t - 1 in lid and t not in lid) else q for t in range(len(F))]; b = write(F, [40] * len(F), R + 'pack/' + n.replace('_', '-') + '.webp', qs, thr)
    r = dict(bytes=b, frames=len(F), total_ms=40 * len(F), q_first=82, q_rest=q)
json.dump(r, open(R + f'logs/loops_{n}.json', 'w'), indent=1); print(n, r)
