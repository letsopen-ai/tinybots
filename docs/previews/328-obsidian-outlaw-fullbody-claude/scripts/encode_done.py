"""Encode loops/done*.npy -> pack/. usage: encode_done.py <done|done_v2|static>"""
import json, sys
from animlib import *
n = sys.argv[1]; Q0, Q, LEV, LO = 82, 36, int(sys.argv[2]) if len(sys.argv) > 2 else 11, 3
if n == 'static':
    f = np.load(R + 'loops/done.npy', mmap_mode='r')[0]; r = dict(bytes=encode_static(np.array(f), R + 'pack/done-static.webp'))
else:
    S = np.load(R + f'loops/{n}.npy', mmap_mode='r'); skip = set(json.load(open(R + f'loops/{n}_skip.json'))); T = [t for t in range(len(S)) if t not in skip]
    F = [quant_alpha(np.array(S[t]), LEV, LO) for t in T]; D = [40 * (b - a) for a, b in zip(T, T[1:] + [len(S)])]
    b = encode(F, D, R + 'pack/' + n.replace('_', '-') + '.webp', q=[Q0] + [Q] * (len(F) - 1))
    r = dict(bytes=b, frames=len(F), total_ms=sum(D), frames_80ms=D.count(80), q_first=Q0, q_rest=Q, alpha_levels=LEV, alpha_cut=LO)
json.dump(r, open(R + f'logs/loops_{n}.json' if n != 'static' else R + 'logs/loops_done_static.json', 'w'), indent=1); print(n, r)
