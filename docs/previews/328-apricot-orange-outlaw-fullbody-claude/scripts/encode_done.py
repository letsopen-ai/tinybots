"""Encode loops/done*.npy -> pack/. usage: encode_done.py <done|done_v2|static>"""
import json, sys
from animlib import *
n = sys.argv[1]; Q0, Q, LEV, LO = 82, int(sys.argv[2]) if len(sys.argv) > 2 else 34, 10, 3
if n == 'static':
    f = np.load(R + 'loops/done.npy', mmap_mode='r')[0]; r = dict(bytes=encode_static(np.array(f), R + 'pack/done-static.webp'))
else:
    S = np.load(R + f'loops/{n}.npy', mmap_mode='r'); skip = set(json.load(open(R + f'loops/{n}_skip.json'))); T = [t for t in range(len(S)) if t not in skip]
    F = [quant_alpha(np.array(S[t]), LEV, LO) for t in T]; F = lock_alpha(F, [np.array(S[t]) for t in T]); D = [40 * (b - a) for a, b in zip(T, T[1:] + [len(S)])]
    from loop_done import CFG
    st = {max(t for k in CFG[n]['lids'] if k for t in k) + 2, 90}          # settle frames: everything still a little off is re-sent
    bl = set(CFG[n]['lids'][1] or ())                                    # both eyes: the rectangle spans cap and chain, so they need more bits
    b = encode(F, D, R + 'pack/' + n.replace('_', '-') + '.webp', q=[Q0 if i == 0 else 78 if t in st else 54 if t in bl else Q for i, t in enumerate(T)])
    r = dict(bytes=b, frames=len(F), total_ms=sum(D), frames_80ms=D.count(80), q_first=Q0, q_rest=Q, alpha_levels=LEV, alpha_cut=LO)
json.dump(r, open(R + f'logs/loops_{n}.json' if n != 'static' else R + 'logs/loops_done_static.json', 'w'), indent=1); print(n, r)
