"""done A (wink + one surge) / B (slow blink + two-beat surge) + poster. Electricity runs on every 40 ms tick."""
import json, sys
from electric import *

ROI = (4, 50, 420, 600); C = np.array([208., 292.])
st = load_state('done')
# fist outline from the matte: farthest opaque pixel along each ray that stays on the fist
al = st.plate[..., 3]
def outline(a, rmax=90):
    for r in np.arange(20, rmax, 1.):
        x, y = C + r * np.array([np.cos(a), np.sin(a)])
        if al[int(y), int(x)] < .6: return r - 5
    return rmax - 12
def root(a, r_in=0): r = outline(a) - r_in; return C + r * np.array([np.cos(a), np.sin(a)])
yy, xx = np.mgrid[ROI[1]:ROI[3], ROI[0]:ROI[2]].astype(np.float32)
# corona hugs the fist silhouette
fm = (al[ROI[1]:ROI[3], ROI[0]:ROI[2]] > .5).astype(np.float32) * np.exp(-(np.hypot(xx - C[0], yy - C[1]) / 78)**4)
halo = cv2.GaussianBlur(fm, (0, 0), 13) * (1 - .93 * cv2.GaussianBlur(fm, (0, 0), 4))
ANG = (-3.75, .30)                                   # free directions: lower-left, over the top, to the face gap
def reach(a): return .62 if a > -.35 else (.8 if a < -3.3 else 1.)

def build(name, N, beats):
    """beats: [(tick, strength, decay ticks)]. Same tick-0 set for A, B and the poster."""
    el = Electric(ROI, N); S = el.strikes
    env = lambda t: sum(b * (np.exp(-(t - t0) / d) if t >= t0 else 0) for t0, b, d in beats)
    def strike(key, birth, life, a, L, **k):
        k.setdefault('branches', 3); S.append(Strike(key, birth % N, life, root(a), a, L * reach(a), **k))
    # common frame-0 set (ages 1-2)
    for i, (a, L, kd) in enumerate([(-2.95, 62, 0), (-2.35, 66, 0), (-1.72, 74, 0), (-1.15, 64, 0), (-.55, 50, 1), (-3.5, 52, 1), (-2.05, 46, 1)]):
        strike(1000 + i, -1 - i % 2, 4 + i % 3, a, L, kind=kd, power=.9, width=.8 if kd else .95)
    S.append(Strike(1100, N - 1, 5, C + 52 * np.array([np.cos(1.0), np.sin(1.0)]), 1.25, 50, power=.75, width=.72, branches=2, both=True))
    # calm crackle: slots that keep re-striking round the fist
    for sl in range(8):
        r = rng('slot', name, sl); t = 2 + int(r.integers(0, 4)); last = None
        while True:
            life = int(r.integers(3, 8))
            if t + life > N: break
            e = env(t); span = (ANG[1] - ANG[0]) / 8; a = ANG[0] + span * (sl + r.uniform(0, 1)) if last is None or r.random() < .5 else np.clip(last + r.normal(0, .35), *ANG)
            last = a; L = r.uniform(40, 78) * (1 + .35 * min(e, 1)); kd = int(r.random() < .24)
            strike(int(r.integers(1 << 30)), t, life, a, L, kind=kd, power=r.uniform(.72, 1.05) + .35 * min(e, 1), width=.85 if kd else 1.05, branches=int(r.integers(2, 4)))
            t += life + int(r.integers(0, 4 if e < .3 else 1))
    # little arcs crawling over the knuckles
    r = rng('crawl', name); t = 4
    while t < N - 8:
        a = r.uniform(-3.4, -.2); b = a + r.choice([-1, 1]) * r.uniform(.5, 1.); p, q = root(a, 9), root(np.clip(b, *ANG), 13); life = int(r.integers(3, 6))
        S.append(Strike(int(r.integers(1 << 30)), t, life, p, 0, 34, power=.62 + .3 * min(env(t), 1), width=.62, branches=1, grav=0, both=True, hook=q, kind=int(r.random() < .15))); t += life + int(r.integers(1, 9))
    # wrist side: short arcs over the forearm fur, closing the ring round the fist
    r = rng('wrist', name); t = 3
    while t < N - 8:
        a = r.uniform(.55, 2.5); life = int(r.integers(3, 7)); p = C + r.uniform(42, 60) * np.array([np.cos(a), np.sin(a)]); e = env(t)
        S.append(Strike(int(r.integers(1 << 30)), t, life, p, a + r.uniform(-.5, .5), r.uniform(34, 58) * (1 + .4 * min(e, 1)), power=.62 + .45 * min(e, 1), width=.72, branches=2, both=True, kind=int(r.random() < .35))); t += life + int(r.integers(0, 7 if e < .3 else 1))
    # surges: waves of long, hot, heavily branched bolts
    for bi, (t0, str_, dec) in enumerate(beats):
        r = rng('surge', name, bi); n = int(round(16 * str_)); off = r.uniform(0, 1)
        for i in range(n):
            a = ANG[0] + (ANG[1] - ANG[0]) * ((i + off + r.uniform(-.3, .3)) % n) / n; dt = int(r.choice([0, 0, 1, 2, 3, 5, 7]) * dec / 9)
            strike(int(r.integers(1 << 30)), t0 + dt, int(r.integers(4, 8)), a, r.uniform(80, 118) * (1 - .04 * dt) * min(1, .55 + .45 * str_), kind=int(r.random() < .25), power=1.2 * min(1.1, .5 + .5 * str_), width=r.uniform(.75, 1.15), branches=int(r.integers(3, 6)))
        for i in range(int(26 * str_)):
            a = r.uniform(-3.5, -.1); v = r.uniform(190, 520) * (.7 if a > -.5 else 1); life = r.uniform(.32, .8)
            el.sparks.append(Spark(int(r.integers(1 << 30)), t0 + int(r.integers(0, max(2, dec))), root(a), (v * np.cos(a), v * np.sin(a) - 70), life, int(r.random() < .55), r.uniform(.7, 1.25)))
    # stray sparks in the calm part (none alive at tick 0)
    r = rng('stray', name); t = 3
    while t < N - 21:
        a = r.uniform(-3.3, -.4); v = r.uniform(110, 260); el.sparks.append(Spark(int(r.integers(1 << 30)), t, root(a), (v * np.cos(a), v * np.sin(a) - 50), r.uniform(.3, .7), int(r.random() < .5), r.uniform(.6, .95)))
        t += int(r.integers(12, 26))
    def gain(t): return (.92 + .10 * np.sin(2 * np.pi * 3 * t / N + .6)) * rng('g', 'zero' if t % N == 0 else name, t % N).uniform(.88, 1.08) * (1 + .22 * min(env(t), 1.2)) if t % N else .95
    def frame(t, lids=(0, 0)):
        P = st.frame(lids); e = min(env(t), 1.3); g = gain(t)
        E = el.render(t, g, (halo, (.45 + .50 * e) * g)); el.spill(P, .9 + .5 * e)
        L = light(E); sl = (slice(ROI[1], ROI[3]), slice(ROI[0], ROI[2])); P[sl] = over(P[sl], L); return P
    return el, env, frame

def lids_from(keys, N):
    """{tick: closure}"""
    a = np.zeros(N); 
    for k, v in keys.items(): a[k] = v
    return a

CFG = {
    # 5.2 s. wink = viewer-left eye only (the larger, nearer one, on the side of the fist); surge lands while it is shut
    'done': dict(N=130, beats=[(50, 1.15, 9)], lids=({46: .38, 47: .86, **{t: 1. for t in range(48, 55)}, 55: .80, 56: .45, 57: .17, 58: .04}, None)),
    # 5.4 s. two beats (small, big), then a slow satisfied blink
    'done_v2': dict(N=135, beats=[(36, .7, 5), (50, 1.2, 11)], lids=[{62: .14, 63: .42, 64: .74, 65: .94, **{t: 1. for t in range(66, 73)}, 73: .90, 74: .68, 75: .44, 76: .24, 77: .10, 78: .03}] * 2)}

def frames(name, ticks=None):
    c = CFG[name]; N = c['N']; _, env, fr = build(name, N, c['beats']); L = [lids_from(k or {}, N) for k in c['lids']]
    for t in (range(N) if ticks is None else ticks): yield t, fr(t, (L[0][t], L[1][t]))

def _chunk(a):
    cv2.setNumThreads(1); n, ticks = a; return [(t, down512(p, box=FINAL_BOX['done'])) for t, p in frames(n, ticks)]

if __name__ == '__main__':
    from multiprocessing import get_context
    W = 4                                            # interleaved tick chunks: identical result, faster
    for n in sys.argv[1:] or CFG:
        with get_context('spawn').Pool(W) as p: f = dict(x for ch in p.map(_chunk, [(n, list(range(i, CFG[n]['N'], W))) for i in range(W)]) for x in ch)
        f = [f[t] for t in range(CFG[n]['N'])]; np.save(R + f'loops/{n}.npy', np.stack(f))
        # calm ticks that may be skipped (previous frame holds 80 ms): no surge, no lid motion, no spark in flight
        c = CFG[n]; N = c['N']; el, env, _ = build(n, N, c['beats']); skip = []
        for t in range(2, N):
            lid = any(u in (k or {}) for k in c['lids'] for u in (t - 1, t, t + 1)); sp = any((u - z.birth) % N * .04 < z.life for z in el.sparks for u in (t, t + 1))
            if env(t) < .1 and not lid and not sp and t - 1 not in skip: skip.append(t)
        json.dump(skip, open(R + f'loops/{n}_skip.json', 'w')); print(n, len(f), 'ticks,', len(skip), 'held')
