"""searching A (calm flutter, one slow swell, one blink) / B (gusty, two flare-ups, escaping ember, double blink) + poster.
The painted flame is lifted into a texture layer over a flame-free glass plate, warped by loop-periodic noise, and put back BEHIND the wire guard.
usage: loop_searching.py [searching|searching_v2 ...]  -> loops/<name>.npy"""
import sys
from electric import *

ROI = (40, 340, 480, 900); X0, Y0, X1, Y1 = ROI; SL = (slice(Y0, Y1), slice(X0, X1))
GX = (138, 250); GY = (524, 646); G = (slice(GY[0], GY[1]), slice(GX[0], GX[1]))          # glass crop
WICK, TIP = np.array([194., 622.]), 569.; H0 = WICK[1] - TIP
WIRES = [[(146, 581), (160, 591), (181, 607), (200, 620), (215, 631), (223, 638)], [(157, 631), (163, 622), (172, 614), (181, 607), (190, 601), (200, 595.5), (212, 590), (224, 585), (236, 580.5), (244, 578.5)]]
OR = np.array([1., .56, .20], np.float32)
st = load_state('searching'); M = st.master
yy, xx = np.mgrid[0:1024, 0:1024].astype(np.float32); gy, gx = yy[G], xx[G]


def harmonic(im, hole, it=900):
    """Smooth membrane fill of hole (bool) from its surroundings."""
    o = im.copy(); o[hole] = wblur(im, (~hole).astype(np.float32), 9.)[hole]
    for _ in range(it): b = cv2.blur(o, (3, 3)); o[hole] = b[hole]
    return o


def split():
    I = M[G][..., :3].copy(); k = 4; w = np.zeros((I.shape[0] * k, I.shape[1] * k), np.uint8)
    for W in WIRES: cv2.polylines(w, [np.int32((np.array(W) - [GX[0], GY[0]] + .5) * k)], False, 255, int(5.5 * k), cv2.LINE_AA)
    w = cv2.resize(w, (I.shape[1], I.shape[0]), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    nw = harmonic(I, w > .05, 200)                                       # wires gone
    T = np.where(w[..., None] > .05, np.clip(I / np.maximum(nw, .02), 0, 1.5), 1)   # wire as transmission; exact at rest
    core = (nw[..., 2] > .62) & (np.abs(gx - 194) < 12) & (gy > 562) & (gy < 625)
    n, lab, s_, _ = cv2.connectedComponentsWithStats(core.astype(np.uint8)); core = lab == 1 + np.argmax(s_[1:, 4])
    hole = cv2.dilate(core.astype(np.uint8), cv2.getStructuringElement(2, (11, 11))) > 0; hole &= gy < 626
    plate = harmonic(nw, hole)
    a = ((nw - plate) / np.maximum(1.0 - plate, .08))[..., 1:].max(-1) * hole; a = np.clip(a, 0, 1)
    col = wblur(nw, (a > .6).astype(np.float32), 2.5); col = np.where((a > .6)[..., None], nw, col)
    a3 = (cv2.GaussianBlur(a.astype(np.float32), (0, 0), .8) * cv2.GaussianBlur(hole.astype(np.float32), (0, 0), 1.))[..., None].repeat(3, 2)
    col = np.clip(col, 0, 1); own = (nw - (plate * (1 - a3) + col * a3)) * cv2.GaussianBlur(hole.astype(np.float32), (0, 0), 1.)[..., None]    # paint detail that must ride WITH the flame
    return plate, a3, col, T, w, own


PL, FA, FC, TW, WM, OWN = split(); RESID = M[G][..., :3] - (PL * (1 - FA) + FC * FA + OWN) * TW
glow0 = cv2.GaussianBlur(FA[..., 1], (0, 0), 8); glowW0 = cv2.GaussianBlur(FA[..., 1], (0, 0), 20)
# inside of the glass (motes, moving halo): egg outline read off the grid zoom
gl = np.interp(gy[:, 0], [531, 540, 560, 580, 600, 615, 630, 637], [33, 37, 44, 47, 47, 44, 36, 30]); GLASS = smooth(0, 5, gl[:, None] - np.abs(gx - 194)) * smooth(530, 535, gy) * (1 - smooth(631, 637, gy))
# light received by brass, paw and fur: warm baked pixels near the lantern
r_ = np.hypot(xx - 194, (yy - 600) * .9); c_ = M[..., :3]; warm = np.clip((c_[..., 0] - c_[..., 2]) / np.maximum(c_.max(-1), .04), 0, 1)
SP = cv2.GaussianBlur((np.exp(-(r_ / 150)**2) * (.25 + .75 * warm)), (0, 0), 1.2) * (M[..., 3] > 0); SP[G] *= 1 - .35 * GLASS; SPR = SP[SL][..., None]


class Noise:
    """Loop-periodic band-limited noise: random-phase Fourier series, unit-ish variance, continuous in t (ticks)."""
    def __init__(s, key, N, lo, hi, tilt=.8):
        r = rng('flame', key); sec = N * .04; s.N = N; k = np.arange(max(1, int(np.ceil(lo * sec))), int(hi * sec) + 1)
        s.k = k; s.p = r.uniform(0, 2 * np.pi, len(k)); a = (k / k[0])**-tilt * r.uniform(.4, 1.3, len(k)); s.a = a / np.sqrt((a**2).sum() / 2)
    def __call__(s, t): return (s.a * np.cos(2 * np.pi * s.k * np.asarray(t, float)[..., None] / s.N + s.p)).sum(-1)


def bump(t, N, w=8.): d = (t + N / 2) % N - N / 2; return np.exp(-(d / w)**2)


CFG = {   # flares: (tick, attack ticks, decay ticks, height gain, light gain, calmness of sway)
    'searching': dict(N=135, amp=1., flares=[(50, 13, 17, .30, .34)], lids={88: .58, 89: 1., 90: .60, 91: .17}, gust=[]),                                     # 5.40 s
    'searching_v2': dict(N=140, amp=1.3, flares=[(34, 3, 7, .36, .42), (58, 3, 9, .48, .55)], lids={92: .58, 93: 1., 94: .60, 95: .17, 100: .58, 101: 1., 102: .60, 103: .17}, gust=[(27, 4, -9.), (52, 4, 8.), (118, 5, -5.)])}   # 5.60 s


class Mote:
    """Ember: buoyant rise, side drift, twinkle."""
    def __init__(s, seed, birth, pos, v, life, size=1., drift=0., esc=False): s.__dict__.update(seed=seed, birth=birth, pos=np.array(pos, float), v=v, life=life, size=size, drift=drift, esc=esc)
    def at(s, a):
        r = rng(s.seed, 'm'); ph = r.uniform(0, 6.3); u = a / s.life
        return s.pos + [s.drift * u + 3.2 * (np.sin(a * .55 + ph) - np.sin(ph)), -s.v * (a - .22 * a * u)]
    def lev(s, a): u = a / s.life; return np.clip(a / 2 + .3, 0, 1) * (1 - u)**.9 * rng(s.seed, 'tw', int(a)).uniform(.6, 1.15)


def motes(name):
    c = CFG[name]; N = c['N']; r = rng('motes', name); o = []
    def add(t, life, **k): o.append(Mote(int(r.integers(1 << 30)), t, (194 + r.uniform(-4, 4), r.uniform(572, 590)), r.uniform(1.9, 2.9), life, r.uniform(.8, 1.15), r.uniform(-16, 16), **k))
    for t, at, de, h, l in c['flares']:
        for i in range(2 if name == 'searching' else 4): add(t + int(r.integers(-1, 6)), int(r.integers(13, 20)))
    for t in ((14, 84, 112) if name == 'searching' else (12, 80, 108, 120)): add(t, int(r.integers(13, 18)))
    if name == 'searching_v2': o.append(Mote(77, 62, (211, 461), 5.4, 25, 1.6, 52, True))         # slips out of the cap vent after the big flare
    return o


def params(name):
    c = CFG[name]; N = c['N']; n = lambda k, lo, hi, tl=.8: Noise((name, k), N, lo, hi, tl)
    SW, SW2, HT, WD, BF, BS, PN = n('sway', .5, 2.6), n('curl', 2., 5.5, .5), n('height', .8, 4.5, .6), n('width', 1., 5., .5), n('flick', 3., 10., .25), n('breath', .2, .7), n('pinch', 1.5, 4.)
    def env(t, i):
        v = 0
        for f in c['flares']:
            d = t - f[0]; v = v + f[i] * (np.exp(-(d / f[1])**2) if d < 0 else np.exp(-(d / f[2])**2 * 1.2) if f[1] > 5 else (1 + d / f[2]) * np.exp(-1.6 * d / f[2]))
        return v
    z = lambda f, t: f(t) - f(np.zeros_like(np.asarray(t, float))) * bump(t, N)
    def zl(f, t, lag):                                                     # travelling wave along the flame, pinned to rest at tick 0
        return f(t - lag) - f(-lag) * bump(t, N)
    def at(t, h):
        """h = height above the wick / rest height (array). returns lateral px, local width factor, height factor, flame gain, light gain"""
        A = c['amp']; k = 1 - bump(t, N, 5.); e = env(t, 3) * k; g = sum(a * np.exp(-((t - t0) / w)**2) for t0, w, a in c['gust'])
        dx = A * (2.3 * zl(SW, t, 2.2 * h) * h**1.5 + 1.15 * zl(SW2, t, 3.2 * h) * h**1.3 * (1 + .8 * e)) + g * h**1.6
        wd = 1 + A * .075 * zl(WD, t, 3. * h) * (1 - .3 * h) - .10 * A * np.clip(zl(PN, t, 4. * h), -1, 2) * h + .16 * e * (1 - .5 * h)
        ht = 1 + .075 * A * z(HT, t) + e - .018 * abs(g)
        li = 1 + .055 * A * z(BF, t) + .050 * z(BS, t) + .04 * A * z(HT, t) + env(t, 4) * k
        return dx, np.clip(wd, .6, 1.6), float(np.clip(ht, .76, 1.62)), float(li)
    return at


def line_dot(buf, p, q, w, lev):
    cv2.line(buf, *[tuple(int(v) for v in np.round(np.array(z) * 2 * 16)) for z in (p, q)], float(lev), max(1, int(round(w * 2))), cv2.LINE_AA, 4)


def build(name):
    c = CFG[name]; N = c['N']; at = params(name); mo = motes(name); hh, ww = gy.shape; cache = {}
    def frame(t):
        lid = c['lids'].get(t, 0)
        if lid not in cache: cache[lid] = st.frame((lid, lid))
        P = cache[lid].copy()
        h1 = (WICK[1] - gy[:, 0]); _, _, ht, li = at(t, np.zeros(1)); hs = h1 / ht                 # source height of every row
        hn = np.clip(hs / H0, 0, 1.25); dx, wd, _, _ = at(t, hn); up = smooth(0, .16, hn)
        mx = WICK[0] + (gx - WICK[0] - dx[:, None]) / (1 + (wd - 1) * up)[:, None]; my = np.where(h1 > 0, WICK[1] - hs, gy[:, 0])[:, None].repeat(ww, 1)
        w = lambda im: cv2.remap(im.astype(np.float32), (mx - GX[0]).astype(np.float32), (my - GY[0]).astype(np.float32), cv2.INTER_CUBIC if im is FA else cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
        fa = np.clip(w(FA), 0, 1); ca = w(np.dstack([FC * FA.max(-1, keepdims=True), FA.max(-1)]).astype(np.float32)[..., :3]); cw = w(FA.max(-1)); fc = np.where(cw[..., None] > .04, ca / np.maximum(cw, .04)[..., None], 1)
        L = li - 1
        # surroundings first: gain on warm-lit brass / fur
        sl = P[SL]; sl[..., :3] = np.clip(sl[..., :3] * (1 + SPR * L * np.array([1.25, 1.0, .72], np.float32)), 0, sl[..., 3:])
        # glass: plate with its own glow gain, moving halo, flame, wires, leftover paint
        gs = cv2.GaussianBlur(fa[..., 1], (0, 0), 8); gw = cv2.GaussianBlur(fa[..., 1], (0, 0), 20)
        dl = ((gs * li - glow0) * .50 + (gw * li - glowW0) * .9)[..., None] * OR * GLASS[..., None]; plate = PL * (1 + np.minimum(L, .28 * np.tanh(L / .28)) * np.array([.55, .50, .40], np.float32) * GLASS[..., None])
        plate = plate + np.where(dl > 0, .75 * np.tanh(dl / .75) * np.maximum(1.02 - plate, 0) * 1.35, dl)      # soft shoulder: a flare never burns the glass out
        plate = np.clip(plate, 0, 1); f = np.clip(fc * (1 + .35 * L), 0, 1); o = plate * (1 - fa) + f * fa + w(OWN)
        gl_ = np.clip(cv2.GaussianBlur(np.maximum(fa[..., 1] - FA[..., 1], 0), (0, 0), 1.2), 0, 1)[..., None] * .55     # glare washes the wire out where the flame moved behind it
        o = o * (TW + (1 - TW) * gl_) + RESID
        m = np.maximum(GLASS, WM * (np.abs(gx - 194) < 46))[..., None]; rim = P[G]; rim[..., :3] = np.clip(rim[..., :3] * (1 - m) + o * m, 0, rim[..., 3:])
        # embers
        buf = np.zeros(((Y1 - Y0) * 2, (X1 - X0) * 2), np.float32); esc = buf.copy(); any_ = [0, 0]
        for z in mo:
            a = t - z.birth
            if 0 <= a < z.life:
                p, q = z.at(a) - [X0, Y0], z.at(max(a - .7, 0)) - [X0, Y0]; line_dot(esc if z.esc else buf, p, q, 1.9 * z.size, 1.3 * z.lev(a)); any_[z.esc] = 1
        for b, on, inside in ((buf, any_[0], True), (esc, any_[1], False)):
            if not on: continue
            d = cv2.resize(b, None, fx=.5, fy=.5, interpolation=cv2.INTER_AREA)
            E = cv2.GaussianBlur(d, (0, 0), .6)[..., None] * np.array([3.4, 2.1, .7]) + cv2.GaussianBlur(d, (0, 0), 2.6)[..., None] * np.array([3.0, 1.1, .12]) * 1.3
            if inside: K = np.zeros(d.shape, np.float32); K[GY[0] - Y0:GY[1] - Y0, GX[0] - X0:GX[1] - X0] = GLASS * np.clip(1 - 1.8 * cv2.GaussianBlur(fa[..., 1], (0, 0), 1.2), 0, 1); E = E * K[..., None]
            P[SL] = over(P[SL], light(E))
        return P
    return frame, at


def frames(name, ticks=None):
    f, _ = build(name)
    for t in (range(CFG[name]['N']) if ticks is None else ticks): yield t, f(t)


if __name__ == '__main__':
    for n in sys.argv[1:] or CFG:
        f = [down512(p, box=FINAL_BOX['searching']) for _, p in frames(n)]; np.save(R + f'loops/{n}.npy', np.stack(f)); print(n, len(f), 'ticks')
