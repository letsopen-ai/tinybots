"""waiting A (one blink, steady trickle) / B (double blink, livelier trickle, brass glint) + poster.
Baked sand thread is removed from the glass; a procedural one falls along the same path: a flowing thread texture, loose grains,
grains rolling down the cone. usage: loop_waiting.py [waiting|waiting_v2 ...]  -> loops/<name>.npy"""
import sys
from electric import *

GX = (168, 308); GY = (332, 606); G = (slice(GY[0], GY[1]), slice(GX[0], GX[1])); SS3 = 3
Y_N, Y_P = 428., 531.; SHARED = 22                                # neck, cone apex; ticks before the seam that A and B share
st = load_state('waiting'); M = st.plate; yy, xx = np.mgrid[0:1024, 0:1024].astype(np.float32); gy, gx = yy[G], xx[G]
xc = lambda y: 238.3 + (np.asarray(y, float) - Y_N) * (.7 / (Y_P - Y_N))             # axis of the baked thread
# fall: gentle acceleration; TAU(y) = ticks after leaving the neck
V0, AC = 4.6, .50
fall = lambda a: Y_N + V0 * a + .5 * AC * a * a
TAU = lambda y: (-V0 + np.sqrt(V0**2 + 2 * AC * np.maximum(np.asarray(y, float) - Y_N, 0))) / AC


def clean_plate():
    """Glass without the thread: each row bridged between its two sides, plus a little of the glass' own row-to-row texture."""
    I = M[G].copy(); o = I.copy()
    for j, y in enumerate(gy[:, 0]):
        if not 427 <= y <= 532: continue
        c = float(xc(y)); hw = np.interp(y, [427, 434, 442, 470, 532], [2.6, 3.6, 5.6, 6.6, 6.6]); cone = 530.5
        if y > cone - 1: continue
        a, b = c - hw, c + hw; ia, ib = int(a) - GX[0], int(np.ceil(b)) - GX[0]; L = I[j, ia - 2:ia + 1].mean(0); R_ = I[j, ib:ib + 3].mean(0); u = np.clip((gx[j] - a) / (b - a), 0, 1)[:, None]
        m = (gx[j] > a) & (gx[j] < b); o[j][m] = (L * (1 - u) + R_ * u)[m]
    k = (np.abs(gx - xc(gy)) < 7.) & (gy > 440) & (gy < 528.5); b = cv2.GaussianBlur(o, (0, 0), sigmaX=1.3, sigmaY=3.0); o[k] = b[k]
    k = (np.abs(gx - xc(gy)) < 7.5) & (gy > 440) & (gy < 528.5); n = rng('grain').normal(0, 1, o.shape[:2]).astype(np.float32); n = cv2.GaussianBlur(n, (0, 0), .8); o[..., :3] *= 1 + (.10 * n * k)[..., None]; o[..., :3] = np.minimum(o[..., :3], o[..., 3:])
    return o


PLATE = clean_plate(); SAND = np.array([.80, .63, .40], np.float32); HI = np.array([1., .88, .64], np.float32); LO_ = np.array([.46, .34, .19], np.float32)
# sand surfaces (colour + place), for landing shimmer
c_ = M[G][..., :3]; sandy = smooth(.10, .2, c_[..., 0] - c_[..., 2]); CONE = sandy * smooth(530, 534, gy) * (np.abs(gx - 238.5) < 30); FUN = sandy * smooth(392, 398, gy) * (1 - smooth(420, 426, gy)) * (gx > 180) * (gx < 296)
grid = lambda key, t: rng(key, t)

CFG = {'waiting': dict(N=137, lids={66: .58, 67: 1., 68: .60, 69: .17}, grains=1.5, clump=.30, glint=[]),                                     # 5.48 s
       'waiting_v2': dict(N=142, lids={58: .58, 59: 1., 60: .60, 61: .17, 66: .58, 67: 1., 68: .60, 69: .17}, grains=2.5, clump=.46, glint=[(92, 15)])}   # 5.68 s


def build(name):
    c = CFG[name]; N = c['N']; SUB = 4; K = lambda t: 'zero' if (t % N) >= N - SHARED or t % N == 0 else name; key_t = lambda t: (t % N) - N if (t % N) >= N - SHARED else t % N
    # thread texture leaving the neck, SUB samples per tick, 9 lateral cells
    tex = np.stack([grid((K(t), 'tex', key_t(t)), 0).uniform(0, 1, (SUB, 9)) for t in range(N)]).reshape(N * SUB, 9)
    r = rng('clump', name); u = np.arange(N * SUB) / (N * SUB); cl = sum(a * np.cos(2 * np.pi * (k * u) + p) for k, a, p in zip((17, 23, 31, 41, 53), r.uniform(.5, 1, 5), r.uniform(0, 6.28, 5))); cl = cl / np.abs(cl).max()
    w = np.clip((20 - np.abs((u * N + N / 2) % N - N / 2 + 9)) / 7, 0, 1); cl = cl * (1 - w)                                              # shared calm density round the seam
    wid = 1 + .16 * np.roll(cl, 9)
    # loose grains: (birth, x offset, lateral speed, speed factor, size, bright); rolling grains on the cone
    fly, roll = [], []
    for t in range(N):
        g = grid((K(t), 'fly', key_t(t)), 0); rate = 1.5 if K(t) == 'zero' else c['grains'] * (1 + .5 * cl[t * SUB])
        for _ in range(int(g.poisson(max(rate, 0)))): fly.append((t + g.uniform(0, 1), g.normal(0, 1.3), g.normal(0, .13), g.uniform(.82, 1.12), g.uniform(.7, 1.2), g.uniform(.6, 1.15)))
        for _ in range(int(g.poisson(.55 * max(rate, 0)))): s = g.choice([-1, 1]); roll.append((t + g.uniform(0, 1), s, g.uniform(1.1, 2.2), g.uniform(7, 13), g.uniform(.6, 1.05), g.uniform(0, 3)))
    H, W = gy.shape
    def frame(t, lid=None):
        lid = c['lids'].get(t, 0) if lid is None else lid; P = st.frame((lid, lid)); o = PLATE.copy()
        # 1. flowing thread
        ys = np.arange(Y_N - 6, Y_P + 2.5, 1 / SS3); s = ((t - TAU(ys)) * SUB) % (N * SUB); i0 = s.astype(int) % (N * SUB); fr = (s - s.astype(int))[:, None]; i1 = (i0 + 1) % (N * SUB)
        T = tex[i0] * (1 - fr) + tex[i1] * fr; den = cl[i0]; wd = wid[i0] * np.interp(ys, [422, 440, 531], [1.7, 2.1, 3.0])
        xs = np.arange(224, 254, 1 / SS3); du = (xs[None] - xc(ys)[:, None]) / wd[:, None]; ce = np.clip((du / 1.35 + 1) * 4, 0, 7.999); j = ce.astype(int); f = ce - j; row = np.arange(len(ys))[:, None]
        v = T[row, j] * (1 - f) + T[row, j + 1] * f                                                        # grain brightness under each sample
        al = np.clip(1.25 - np.abs(du) * .95 - .55 * (1 - v) * np.abs(du), 0, 1) * np.clip(.84 + c['clump'] * den[:, None] + .35 * (v - .5), .22, 1) * smooth(Y_N - 6, Y_N + 1, ys)[:, None]
        col = LO_ + (SAND - LO_) * np.clip(v * 2.0, 0, 1)[..., None] + (HI - SAND) * np.clip(v * 2.6 - 1.45, 0, 1)[..., None]; col = col * (1 - .22 * np.clip(du, 0, 1))[..., None]
        A = np.zeros((H * SS3, W * SS3, 4), np.float32); a0 = int(round((ys[0] - GY[0]) * SS3)); b0 = (224 - GX[0]) * SS3; A[a0:a0 + len(ys), b0:b0 + len(xs)] = np.dstack([col * al[..., None], al])
        # 2. loose grains (short motion streaks) and grains tumbling down the cone
        def dot(p, q, sz, br):
            k = np.zeros(A.shape[:2], np.float32); cv2.line(k, *[tuple(int(round(z * SS3 * 16)) for z in (e[0] - GX[0] + .33, e[1] - GY[0] + .33)) for e in (p, q)], float(min(br, 1)), max(1, int(round(1.25 * sz * SS3))), cv2.LINE_AA, 4)
            x0, x1 = int(min(p[0], q[0]) - GX[0] - 4) * SS3, int(max(p[0], q[0]) - GX[0] + 5) * SS3; y0, y1 = int(min(p[1], q[1]) - GY[0] - 4) * SS3, int(max(p[1], q[1]) - GY[0] + 5) * SS3; w_ = (slice(max(y0, 0), y1), slice(max(x0, 0), x1))
            kk = k[w_][..., None]; cc = SAND + (HI - SAND) * np.clip(br, 0, 1); A[w_] = np.dstack([cc * kk, kk]) + A[w_] * (1 - kk)
        for b, dx, vx, sp, sz, br in fly:
            a = (t - b) % N; y = Y_N + (fall(a * sp) - Y_N)
            if a < 19 and y < Y_P + .6: x = float(xc(y)) + dx * min(1, .4 + a / 5) + vx * a; y2 = max(y - 2.0 - .22 * a, Y_N); dot((x, y), (x, y2), sz, br)
        for b, s_, v_, life, sz, lift in roll:
            a = (t - b) % N
            if a < life: d = 1.5 + v_ * a; x = 238.6 + s_ * d; y = 531.5 + .62 * d - lift * np.sin(np.pi * min(a / 3.5, 1)); dot((x, y), (x - s_ * .8, y - .5), sz * .95, (1 - a / life)**.7)
        A = cv2.resize(A, (W, H), interpolation=cv2.INTER_AREA)
        # 3. live surfaces: landing grains twinkle near the apex, grains creep in the funnel
        e = np.zeros((H, W), np.float32); g = grid((K(t), 'tw', key_t(t)), 0)
        for z_, n_, amp in ((CONE, 8, .22), (FUN, 7, .17)):
            for _ in range(n_):
                if z_ is CONE: d = min(abs(g.normal(0, 15)), 27); x, y = 238.6 + g.choice([-1, 1]) * d, 533 + .62 * d + abs(g.normal(0, 7))
                else: y = 420 - abs(g.normal(0, 12)); x = 238 + g.uniform(-1, 1) * np.interp(y, [350, 380, 420], [54, 34, 5])
                xi, yi = int(x) - GX[0], int(y) - GY[0]
                if 1 <= xi < W - 1 and 1 <= yi < H - 1: e[yi:yi + 2, xi:xi + 2] += amp * g.uniform(.4, 1) * z_[yi, xi]
        o[..., :3] = np.minimum(o[..., :3] * (1 + cv2.GaussianBlur(e, (0, 0), .6)[..., None] * np.array([1.9, 1.75, 1.4])), o[..., 3:]); P[G] = np.clip(A + o * (1 - A[..., 3:]), 0, 1)
        # 4. B: one soft glint sliding along the front of the top rim, then a small kiss of light on the glass
        for t0, d in c['glint']:
            u_ = (t - t0) / d
            if 0 <= u_ <= 1:
                b = (slice(234, 278), slice(126, 346)); q = P[b]; cx = 122 + 228 * (u_ * u_ * (3 - 2 * u_)); k = np.exp(-((xx[b] + .5 * (yy[b] - 256) - cx) / 18)**2) * np.sin(np.pi * u_)**.6
                solid = cv2.GaussianBlur(cv2.erode((M[b][..., 3] > .99).astype(np.uint8), np.ones((9, 9))).astype(np.float32), (0, 0), 1.); brass = smooth(.03, .12, (q[..., 0] - q[..., 2])) * solid; q[..., :3] = np.clip(q[..., :3] * (1 + .95 * (k * brass)[..., None]) + (.07 * k * brass)[..., None] * HI, 0, q[..., 3:])
        return P
    return frame


if __name__ == '__main__':
    for n in sys.argv[1:] or CFG:
        fn = build(n); f = [down512(fn(t), box=FINAL_BOX['waiting']) for t in range(CFG[n]['N'])]; np.save(R + f'loops/{n}.npy', np.stack(f)); print(n, len(f), 'ticks')
