"""Encode loops/working*.npy -> pack/. usage: encode_working.py <working|working_v2|static> [q]"""
import json, sys
from animlib import *
n = sys.argv[1]; Q0, Q, LEV, LO = 82, int(sys.argv[2]) if len(sys.argv) > 2 else 36, 11, 3
if n == 'static': r = dict(bytes=encode_static(np.array(np.load(R + 'loops/working.npy', mmap_mode='r')[0]), R + 'pack/working-static.webp'))
else:
    S = np.load(R + f'loops/{n}.npy', mmap_mode='r'); skip = set(json.load(open(R + f'loops/{n}_skip.json'))); T = [t for t in range(len(S)) if t not in skip]
    from loop_working import CFG
    c = CFG[n]; hot = {t0 + i for t0, *_ in c['hits'] for i in range(4)}           # wide flash falloff needs fine alpha or it shows contour rings
    F = [quant_alpha(np.array(S[t]), 30 if t in hot else LEV, 2 if t in hot else LO) for t in T]; F = lock_alpha(F, [np.array(S[t]) for t in T]); D = [40 * (b - a) for a, b in zip(T, T[1:] + [len(S)])]
    # fully moving body frames may be soft; the frame that settles a region stays on screen for seconds, so it is coded well
    lean = set(c['lean']) | set(c['sink'])
    HQ = {max(lean, default=-2) + 1, max(c['ang']) + 1, max(c['lids']) + 1}; HQ -= lean
    q = [Q0 if i == 0 else Q0 if t in HQ else 46 if n == 'working' and t == 44 else 28 if t in lean else Q for i, t in enumerate(T)]
    b = encode(F, D, R + 'pack/' + n.replace('_', '-') + '.webp', q=q)
    r = dict(bytes=b, frames=len(F), total_ms=sum(D), frames_80ms=D.count(80), q_first=Q0, q_rest=Q, q_lean=28, q_settle=Q0, alpha_levels=LEV, alpha_cut=LO)
json.dump(r, open(R + f'logs/loops_{"working_static" if n == "static" else n}.json', 'w'), indent=1); print(n, r)
