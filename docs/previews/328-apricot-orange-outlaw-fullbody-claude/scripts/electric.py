"""Procedural living electricity (arcs, glow, sparks, light spill). Deterministic and loop-safe.

All time is in 40 ms ticks. A Strike lives for a few ticks; its skeleton drifts slowly, while a fine jitter is
re-rolled each tick, so consecutive frames are clearly the same bolt trembling, then it dies and another one strikes.
Every event is evaluated at age (t - birth) mod N, so the loop closes without a seam.
"""
from animlib import *

SS = 2                                  # supersampling of the line raster
AMBER, HOT = 0, 1


def fractal(r, n, rough):
    """Midpoint-displacement offsets, 2**n+1 points, ends pinned."""
    o = np.zeros(2); amp = 1.
    for _ in range(n):
        mid = (o[:-1] + o[1:]) / 2 + r.normal(0, amp, len(o) - 1); q = np.empty(len(o) * 2 - 1); q[::2] = o; q[1::2] = mid; o = q; amp *= rough
    return o


class Strike:
    def __init__(s, seed, birth, life, root, ang, length, power=1., kind=AMBER, grav=.10, branches=3, width=1., hook=None, both=False):
        s.__dict__.update(seed=seed, birth=birth, life=life, root=np.array(root, float), ang=ang, length=length, power=power, kind=kind, grav=grav, branches=branches, width=width, hook=hook, both=both)

    def _path(s, key, a, b, age, n, amp):
        """Jagged path a->b: slow morph between two fractals + per-tick tremble."""
        L = np.hypot(*(b - a)) + 1e-6; nrm = np.array([-(b - a)[1], (b - a)[0]]) / L
        f0, f1 = (fractal(rng(s.seed, key, k), n, .60) for k in (0, 1)); w = age / max(s.life, 1)
        j = fractal(rng(s.seed, key, 'j', age), n, .72)
        off = (f0 * (1 - w) + f1 * w) * .85 + j * .38
        t = np.linspace(0, 1, 2**n + 1); al = fractal(rng(s.seed, key, 'a'), n, .6) * .25
        p = a + (b - a) * np.clip(t + al * .18, 0, 1)[:, None] + nrm * (off * amp * L)[:, None]
        p[:, 1] += s.grav * L * t**2
        return p

    def polylines(s, age):
        """[(points, width, brightness)] at this age."""
        r = rng(s.seed, 'main'); grow = (.82, .96)[age] if age < 2 else 1.
        rj = rng(s.seed, 'tip', age)
        ang = s.ang + .10 * np.sin(age * .9 + s.seed % 7) + rj.normal(0, .05)
        L = s.length * grow * rj.uniform(.90, 1.08)
        tip = s.root + L * np.array([np.cos(ang), np.sin(ang)]) if s.hook is None else np.array(s.hook, float) + rj.normal(0, 2.5, 2)
        main = s._path('m', s.root, tip, age, 5, .115); out = [(main, 1., 1.)]
        for b in range(s.branches):
            i = int(r.uniform(.12, .70) * 32); side = r.choice([-1, 1]); da = side * r.uniform(.45, 1.05); bl = s.length * r.uniform(.22, .50) * (1.1 - i / 45)
            if rng(s.seed, 'on', b, age).random() < .18: continue           # twigs cut in and out
            d = main[min(i + 3, 32)] - main[i - 2]; a2 = np.arctan2(d[1], d[0]) * .5 + ang * .5 + da
            q = main[i] + bl * grow * np.array([np.cos(a2), np.sin(a2)]); tw = s._path(f'b{b}', main[i], q, age, 4, .13); out.append((tw, .62, .72))
            if bl > 16:
                k = int(r.uniform(5, 12)); a3 = a2 - side * r.uniform(.5, 1.)
                out.append((s._path(f'c{b}', tw[k], tw[k] + bl * .42 * np.array([np.cos(a3), np.sin(a3)]), age, 3, .14), .42, .5))
        return out

    def level(s, age):
        fl = rng(s.seed, 'fl', age).uniform(.68, 1.1); u = age / s.life
        return s.power * fl * (1 - .55 * u**2) * (1.15 if age <= 1 else 1)


class Spark:
    """Ballistic mote: gravity + drag closed form, drawn as a short velocity streak."""
    def __init__(s, seed, birth, pos, vel, life, kind, size=1., g=430., drag=2.6):
        s.__dict__.update(seed=seed, birth=birth, pos=np.array(pos, float), vel=np.array(vel, float), life=life, kind=kind, size=size, g=np.array([0, g]), drag=drag)

    def at(s, t):
        k = s.drag; e = (1 - np.exp(-k * t)) / k
        return s.pos + s.vel * e + s.g * (t - e) / k

    def level(s, t):
        u = t / s.life; tw = rng(s.seed, 'tw', int(t * 25)).uniform(.65, 1.1)
        return (1 - u)**1.25 * tw


class Electric:
    STREAK, LAG = 16, .028               # spark trail: max px, seconds
    def __init__(s, roi, N):
        s.x0, s.y0, s.x1, s.y1 = roi; s.N = N; s.strikes = []; s.sparks = []

    def render(s, t, gain=1., aura=None):
        """HDR emission (1024,1024,3 cropped to roi) at tick t. aura = (mask_roi, level) adds a soft corona."""
        W, H = s.x1 - s.x0, s.y1 - s.y0; buf = np.zeros((2, H * SS, W * SS), np.float32)
        tmp = np.zeros((H * SS, W * SS), np.float32)
        def line(k, pts, wid, lev, both=False):
            tmp[:] = 0; q = (pts - [s.x0, s.y0]) * SS; n = len(q) - 1; sh = 4
            for i in range(n):
                tp = 1 - .62 * i / n if not both else .25 + .75 * np.sin(np.pi * (.06 + .88 * i / n))   # taper to the tip / both ends
                wf = wid * tp * SS; w = max(1, int(round(wf))); lv_ = min(1, wf / w); a, b = (tuple(int(v) for v in np.round(z * 2**sh)) for z in (q[i], q[i + 1]))
                cv2.line(tmp, a, b, float(lev * lv_ * (1 - .40 * i / n)), w, cv2.LINE_AA, sh)
            np.maximum(buf[k], tmp, out=buf[k])
        for z in s.strikes:
            age = (t - z.birth) % s.N
            if age < z.life:
                lv = z.level(age)
                for p, w, l in z.polylines(age): line(z.kind, p, 1.9 * z.width * w * (.85 + .2 * min(lv, 1.4)), lv * l, z.both and l == 1.)
        for z in s.sparks:
            a = ((t - z.birth) % s.N) * .04
            if a < z.life:
                p = z.at(a); q = z.at(max(0, a - s.LAG)); d = p - q; L = np.hypot(*d); q = p - d * min(1, s.STREAK / max(L, 1e-6)) if L > s.STREAK else q
                if np.hypot(*(p - q)) < 1.2: q = p - [0, 1.2]
                line(z.kind, np.array([p, (p + q) / 2, q]), 2.7 * z.size, 1.25 * z.level(a))
        E = np.zeros((H, W, 3), np.float32)
        # AMBER = body of the lightning (deep amber halo, so it also reads on light backgrounds), HOT = white-gold accents
        pal = {AMBER: ((3.4, 2.75, 1.5), (2.6, .90, .04), (1.05, .33, .01)), HOT: ((3.6, 3.3, 2.6), (2.9, 1.75, .42), (1.0, .46, .05))}
        for k in (0, 1):
            if not buf[k].any(): continue
            c = cv2.resize(buf[k], (W, H), interpolation=cv2.INTER_AREA) * gain
            core = cv2.GaussianBlur(c, (0, 0), .55) * 1.25; g1 = cv2.GaussianBlur(c, (0, 0), 2.6); g2 = cv2.GaussianBlur(c, (0, 0), 9)
            for im, col, amt in ((core, pal[k][0], 1.), (g1, pal[k][1], 1.3), (g2, pal[k][2], 1.25)):
                E += im[..., None] * np.array(col, np.float32) * amt
        s.field = cv2.GaussianBlur(E, (0, 0), 20)
        if aura is not None:
            m, lv = aura; E += m[..., None] * np.array((1.0, .34, .03), np.float32) * lv
        ed = np.minimum.reduce([smooth(0, 14, np.arange(W))[None].repeat(H, 0), smooth(0, 14, np.arange(H))[:, None].repeat(W, 1)])   # never a hard roi/canvas cut
        return E * ed[..., None]

    def spill(s, P, amt=1.):
        """Coloured light on the character's own pixels (keeps fur texture: multiplies it)."""
        sl = (slice(s.y0, s.y1), slice(s.x0, s.x1)); c = P[sl]; a = c[..., 3:]; l = (c[..., :3] @ LUM)[..., None]
        f = s.field * np.array([1., .74, .22], np.float32) * amt      # fur and brass receive amber light: white arc cores must not turn them pink
        c[..., :3] = np.clip(c[..., :3] + f * (l * 3.2 + .035 * a), 0, a)
