"""working A (one deliberate strike) / B (two quick taps) + poster. 40 ms ticks.
usage: loop_working.py [working|working_v2 ...]   -> loops/<name>.npy + <name>_skip.json"""
import json, sys
from electric import *
from rig_working import Rig, BOLT, PIV

ROI = (0, 400, 560, 960); X0, Y0, X1, Y1 = ROI; SL = (slice(Y0, Y1), slice(X0, X1))
CON = np.array([222., 699.]); rig = Rig(); st = load_state('working'); CH = np.clip(st.master[..., 3] * 0 + 1, 0, 1)
CH = load_rgba(R + 'art/working_rig_char.png')[..., 3]; MA = np.maximum(st.master[..., 3], 1e-4); CMASK = np.clip(CH / MA, 0, 1)   # character share of each master pixel
yy, xx = np.mgrid[0:1024, 0:1024].astype(np.float32); RY, RX = yy[SL], xx[SL]; HGT = np.clip((905 - yy) / 850, 0, 1)**1.35
GL = rig.glow[SL]; GC = np.array([252., 795.]); BM = cv2.GaussianBlur(cv2.dilate((GL.max(-1) > .12).astype(np.uint8), np.ones((3, 3))).astype(np.float32), (0, 0), .9)[..., None]   # light stays inside the recess

CFG = {
    # 5.2 s: one heavy strike. contact at tick 50 (2.00 s)
    'working': dict(N=130, hits=[(50, 1.15, 9)], n_sp=[28], charm=[(50, 10)],
        ang={37: 2, 38: 6.5, 39: 13, 40: 20, 41: 26, 42: 30.5, 43: 33.5, 44: 35.2, 45: 35.9, 46: 36, 47: 35, 48: 28.5, 49: 15, 50: 0, 51: 0, 52: 4.2, 53: 6.6, 54: 7.2, 55: 5.6, 56: 2.4, 57: 0, 58: 1.5, 59: 2.0, 60: 1.1},
        lean={37: .4, 38: 1.2, 39: 2.5, 40: 4, 41: 5.3, 42: 6.3, 43: 7, 44: 7.3, 45: 7.3, 46: 7.3, 47: 6.4, 48: 3, 49: -1.2, 50: -4, 51: -4.4, 52: -3.4, 53: -2, 54: -.9, 55: -.3},
        sink={50: 2, 51: 2.6, 52: 1.9, 53: 1.1, 54: .5}, lids={49: .12, 50: .34, 51: .46, 52: .40, 53: .27, 54: .14, 55: .05}, bounce=[57]),
    # 5.4 s: tap - tap, contacts at ticks 46 and 55 (1.84 / 2.20 s); calm blink later
    'working_v2': dict(N=135, hits=[(46, .55, 4), (55, .75, 6)], n_sp=[11, 15], charm=[(46, 4.5), (55, 5.5)],
        ang={39: 4, 40: 9.5, 41: 14, 42: 16.5, 43: 17, 44: 14, 45: 6, 46: 0, 47: 3.5, 48: 9, 49: 14, 50: 17.5, 51: 19, 52: 19.2, 53: 16, 54: 7, 55: 0, 56: 0, 57: 2.6, 58: 3.6, 59: 2.2, 60: 0, 61: .8},
        lean={46: -1.2, 47: -1, 48: -.4, 55: -1.8, 56: -1.8, 57: -1.2, 58: -.6}, sink={46: .9, 47: .5, 55: 1.3, 56: 1.1, 57: .5}, lids={96: .58, 97: 1., 98: .60, 99: .17}, bounce=[60])}


def tip(deg, p=CON):
    return np.array(rig.fwd(p[0], p[1], 1., deg))


def bolt_pt(r):
    """Random point on the emblem outline and its outward direction."""
    i = int(r.integers(len(BOLT))); a, b = BOLT[i], BOLT[(i + 1) % len(BOLT)]; p = a + (b - a) * r.uniform(.0, 1); d = p - GC; return p.astype(float), float(np.arctan2(d[1], d[0]))


def build(name):
    c = CFG[name]; N = c['N']; el = Electric(ROI, N); el.STREAK, el.LAG = 30, .036; S = el.strikes; A = np.zeros(N)
    for k, v in c['ang'].items(): A[k] = v
    env = lambda t: sum(b * (np.exp(-(t - t0) / d) if t >= t0 else 0) for t0, b, d in c['hits'])
    sd = lambda r: int(r.integers(1 << 30)); first = min(c['ang'])
    # shared tick-0 set (A, B, poster)
    for i, (p, a, L, hk) in enumerate([((277, 746), -.7, 34, None), ((224, 799), 2.7, 32, None), ((262, 744), 0, 50, (250, 703)), ((150, 699), 0, 40, (192, 701)), ((262, 698), 0, 40, (304, 694)), ((281, 778), .2, 30, None)]):
        S.append(Strike(2000 + i, N - 1 - i % 2, 4 + i % 3, p, a, L, power=.85, width=.72, branches=2, grav=0, hook=hk, both=hk is not None))
    for i, (vx, vy) in enumerate([(-150, -190), (120, -240), (205, -120), (-60, -270)]):
        el.sparks.append(Spark(2100 + i, N - 2 - i % 3, CON + [(-24, 26)[vx > 0], 0], (vx, vy), .42, GOLD, .85))
    def slot(key, t, gap, fn):
        r = rng(key, name)
        while True:
            life = int(r.integers(3, 7))
            if t + life > N: break
            fn(r, t, life); t += life + int(r.integers(*gap)) * (0 if env(t) > .3 else 1)
    pw = lambda r, t: r.uniform(.6, .9) + .5 * min(env(t), 1)
    def crawl(r, t, life):                                       # off the emblem, over the iron
        p, a = bolt_pt(r); S.append(Strike(sd(r), t, life, p, a + r.uniform(-.6, .6), r.uniform(26, 46) * (1 + .7 * min(env(t), 1)), power=pw(r, t), width=.68, branches=2, grav=0))
    def climb(r, t, life):                                       # emblem -> contact zone
        x = r.uniform(196, 252); S.append(Strike(sd(r), t, life, (r.uniform(250, 276), 745), 0, 50, power=pw(r, t), width=.7, branches=2, grav=0, both=True, hook=(x, 703)))
    def top(r, t, life):                                         # skitter along the anvil top
        x = r.uniform(136, 262); w = r.uniform(32, 62); yb = lambda q: 704 - .048 * (q - 129) + r.uniform(-4, 3)
        S.append(Strike(sd(r), t, life, (x, yb(x)), 0, w, power=pw(r, t), width=.66, branches=2, grav=-.12, both=True, hook=(x + w, yb(x + w)), kind=int(r.random() < .18)))
    def horn(r, t, life):                                        # short arcs jumping off the edges
        x = r.choice([r.uniform(60, 130), r.uniform(330, 400)]); S.append(Strike(sd(r), t, life, (x, 711), r.uniform(-2.3, -.8), r.uniform(24, 42), power=pw(r, t), width=.62, branches=1, grav=0, kind=int(r.random() < .25)))
    for i in range(2): slot(f'crawl{i}', 2 + 2 * i, (0, 5), crawl)
    slot('climb', 3, (2, 9), climb); slot('top0', 2, (1, 7), top); slot('top1', 5, (3, 10), top); slot('horn', 4, (4, 14), horn)
    # charge: thin links between the lifted hammer face and the anvil (A only: it builds up before the heavy strike)
    r = rng('link', name)
    for t in range(first + 1, c['hits'][-1][0]):
        d = A[t]
        if 3 < d < 40 and (t % 2 == 0 or name == 'working'):
            if name != 'working' and r.random() < .5: continue
            ox = r.uniform(-22, 24); h = tip(d, CON + [ox, -1]); g = CON + [r.uniform(-30, 34), 0]
            S.append(Strike(sd(r), t, 2 if t + 1 < c['hits'][0][0] - 3 else 1, g, 0, 60, power=.75 + .3 * d / 36, width=.72, branches=2, grav=0, both=True, hook=h))
    # impacts
    for bi, (t0, b, dec) in enumerate(c['hits']):
        r = rng('hit', name, bi); n = int(round(8 * b))
        for i in range(n):
            a = -np.pi * (.04 + .92 * (i + r.uniform(.2, .8)) / n); dt = int(r.choice([0, 0, 1, 2, 4]) * dec / 9); side = -26 if np.cos(a) < 0 else 28
            S.append(Strike(sd(r), t0 + dt, int(r.integers(3, 7)), CON + [side, 1], a, r.uniform(62, 112) * (.6 + .4 * b), power=.6 + .55 * b, width=r.uniform(.75, 1.1), branches=int(r.integers(2, 5)), kind=int(r.random() < .2)))
        for i in range(2 + int(3 * b)):
            p, a = bolt_pt(r); S.append(Strike(sd(r), t0 + i % 3, 5, p, a, r.uniform(44, 74) * (.6 + .4 * b), power=.5 + .6 * b, width=.9, branches=3, grav=0))
        for i in range(c['n_sp'][bi]):
            lf = i % 2; e = r.uniform(.12, 1.30); v = r.uniform(380, 1050) * (.70 + .30 * b) * (1 - .22 * lf); s_ = -1 if lf else 1
            el.sparks.append(Spark(sd(r), t0 - r.uniform(.2, 1.1) + r.choice([0, 0, 0, 1]), CON + [s_ * r.uniform(18, 30), r.uniform(-2, 2)], (s_ * v * np.cos(e), -v * np.sin(e)), r.uniform(.34, .8), int(r.random() < .92), r.uniform(1.0, 1.75) * (.8 + .2 * b), g=1000., drag=3.1))
    for t0 in c['bounce']:
        r = rng('bounce', name, t0)
        for i in range(4):
            s_ = -1 if i % 2 else 1; v = r.uniform(140, 300); e = r.uniform(.3, 1.1); el.sparks.append(Spark(sd(r), t0 - .5, CON + [s_ * 25, 0], (s_ * v * np.cos(e), -v * np.sin(e)), r.uniform(.22, .4), GOLD, .8, g=700.))

    def charm(t):
        d = 0.
        for t0, a in c['charm']:
            u = ((t - t0) % N) * .04
            if u < 1.5: d += a * np.sin(2 * np.pi * u / .62) * np.exp(-u / .5) * (1 - smooth(.95, 1.5, u)) * 1.25
        return float(d) if abs(d) > .06 else None

    def emblem(t, e):
        """The inlaid bolt: re-lit each tick with a trembling outline, travelling hot spot and flicker."""
        z = t % N == 0; r = rng('emb', 'zero' if z else name, t % N); h, w = GL.shape[:2]
        nz = [cv2.resize(r.normal(0, 1, (9, 9)).astype(np.float32), (w, h), interpolation=cv2.INTER_CUBIC) for _ in (0, 1)]   # knots 62 px apart: sways the whole limb
        nf = [cv2.resize(r.normal(0, 1, (36, 36)).astype(np.float32), (w, h), interpolation=cv2.INTER_CUBIC) for _ in (0, 1)]  # 16 px: ragged edge
        snap = 1. + (1.1 if r.random() < .14 else 0) + .45 * min(e, 1); j = r.normal(0, .55, 2) * snap; rot, sc = r.normal(0, .011) * snap, 1 + r.normal(0, .010) * snap
        dx, dy = RX - GC[0], RY - GC[1]; mx = (dx * np.cos(rot) + dy * np.sin(rot)) / sc + GC[0] - j[0] + 1.5 * np.tanh((nz[0] * .5 + nf[0] * .6) * snap / 1.5); my = (-dx * np.sin(rot) + dy * np.cos(rot)) / sc + GC[1] - j[1] + 1.5 * np.tanh((nz[1] * .5 + nf[1] * .6) * snap / 1.5)
        g = cv2.remap(GL, (mx - X0).astype(np.float32), (my - Y0).astype(np.float32), cv2.INTER_LINEAR)
        lev = (.80 + .16 * np.sin(2 * np.pi * 7 * t / N + .8)) * r.uniform(.74, 1.16) if not z else .95
        c0 = 745 + 104 * ((t * 7 / N * 2.2) % 1); hot = .34 * np.exp(-((RY - c0) / 15)**2) + .30 * np.exp(-((RY - r.uniform(745, 845)) / 9)**2)
        g = g * (lev * (1 + hot) + .55 * e)[..., None] * (.12 + .88 * BM)
        bl = cv2.GaussianBlur(g, (0, 0), 7) * .55 + cv2.GaussianBlur(g, (0, 0), 22) * .5
        return g + g.max(-1, keepdims=True)**2 * np.array([.20, .17, .10]) * (1 + 1.5 * e), bl * np.array([.8, .62, 1.15]) * (1 + .9 * e)

    def flash(t):
        F = np.zeros((Y1 - Y0, X1 - X0, 3), np.float32)
        for t0, b, _ in c['hits']:
            k = {0: 1., 1: .5, 2: .2, 3: .07}.get(t - t0, 0) * (.35 + .65 * b)
            if k:
                dx, dy = RX - CON[0], RY - CON[1]; s = 1 + .22 * (t - t0)
                core = np.exp(-((dx / (44 * s))**2 + (dy / (7.5 * s))**2)); mid = np.exp(-((dx / (64 * s))**2 + (dy / (26 * s))**2)); far = np.exp(-(dx**2 + dy**2) / (88 * s)**2)
                F += k * (core[..., None] * np.array([3.4, 2.9, 2.2]) + mid[..., None] * np.array([1.15, .62, .12]) + far[..., None] * np.array([.26, .12, .03])).astype(np.float32)
        return F

    def gain(t): return .95 if t % N == 0 else (.93 + .09 * np.sin(2 * np.pi * 4 * t / N + .6)) * rng('g', name, t % N).uniform(.86, 1.1) * (1 + .22 * min(env(t), 1.2))

    def frame(t, fx=True):
        e = min(env(t), 1.3); q = c['charm']; P = st.frame((c['lids'].get(t, 0),) * 2, charm(t)); C = P * CMASK[..., None]
        ln, sk = c['lean'].get(t, 0), c['sink'].get(t, 0)
        if ln or sk:
            k = HGT * (1 - rig.W); C = np.clip(cv2.remap(C, xx - ln * k, yy - sk * k, cv2.INTER_CUBIC), 0, 1); C[..., :3] = np.minimum(C[..., :3], C[..., 3:])
        a1, a0 = A[t], A[t - 1]
        if a0 - a1 > 5 and a1 > 0: C = np.mean([rig.arm(C, a1 + (a0 - a1) * s) for s in np.linspace(0, .42, 8)], 0)   # shutter smear, fast downswing only
        else: C = rig.arm(C, a1)
        B = rig.anvil(a1)
        if fx:
            g, bl = emblem(t, e); al = B[SL][..., 3:]; B = B.copy(); B[SL][..., :3] = np.minimum(B[SL][..., :3] + g * al, al)
        P = over(B, C)
        if fx:
            E = el.render(t, gain(t)) + flash(t); el.field = el.field + cv2.GaussianBlur(flash(t), (0, 0), 30) * .62 + bl.astype(np.float32) * .55
            el.spill(P, .9 + .5 * e); hide = 1 - C[SL][..., 3:] * (1 - .25 * min(e, 1))
            P[SL] = over(P[SL], light(E + bl * .30 * hide))
        return P
    return c, A, el, env, frame


def _chunk(a):
    cv2.setNumThreads(1); n, ticks = a; fr = build(n)[-1]; return [(t, down512(fr(t), box=FINAL_BOX['working'])) for t in ticks]


if __name__ == '__main__':
    from multiprocessing import get_context
    W = 5                                                        # interleaved tick chunks: identical result, 4x faster
    for n in sys.argv[1:] or CFG:
        c, A, el, env, fr = build(n); N = c['N']
        with get_context('spawn').Pool(W) as p: out = dict(x for ch in p.map(_chunk, [(n, list(range(i, N, W))) for i in range(W)]) for x in ch)
        np.save(R + f'loops/{n}.npy', np.stack([out[t] for t in range(N)]))
        busy = lambda t: A[t % N] != 0 or t in c['lids'] or t in c['lean'] or env(t) > .1 or any(0 <= (t - t0) * .04 < 1.5 for t0, _ in c['charm']) or any(((u - z.birth) % N) * .04 < z.life for z in el.sparks for u in (t, t + 1))
        skip = []
        for t in range(2, N):
            if not busy(t) and not busy(t - 1) and t - 1 not in skip: skip.append(t)
        json.dump(skip, open(R + f'loops/{n}_skip.json', 'w')); print(n, N, 'ticks,', len(skip), 'held')
