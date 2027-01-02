"""Obsidian Outlaw animation core. Deterministic, local: numpy / OpenCV / Pillow only.

Internal image format: float32 premultiplied RGBA, 0..1, 1024x1024, RGB order.
  load_state(s)              -> State (master, plate, charm, eye rigs)
  State.frame(lids, charm)   -> premultiplied frame; lids=(viewer-left, viewer-right) closure 0..1
  over(dst, src)             -> premultiplied "src over dst"
  light(P)                   -> emissive premultiplied RGBA; straight colour always has max channel 1
  down512(P)                 -> premultiplied Lanczos downsample, returns straight uint8 RGBA
  encode(frames, durs, out)  -> img2webp, returns bytes
"""
import json, os, shutil, subprocess, tempfile
import cv2, numpy as np
from PIL import Image

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + '/'
STATES = ('idle', 'working', 'searching', 'waiting', 'done')
LUM = np.array([.299, .587, .114], np.float32)

# Hand-read seeds (1024 px): silhouette box of lid+globe, and the two rest-rim corners.
EYES = dict(
    idle=(dict(box=(372, 253, 501, 390), rim=(374, 303, 499, 303)), dict(box=(517, 251, 644, 390), rim=(519, 303, 643, 304))),
    working=(dict(box=(482, 266, 582, 384), rim=(484, 329, 580, 312)), dict(box=(590, 244, 702, 365), rim=(592, 307, 700, 288))),
    searching=(dict(box=(432, 257, 524, 374), rim=(434, 302, 523, 307)), dict(box=(537, 264, 649, 387), rim=(538, 310, 648, 319))),
    waiting=(dict(box=(380, 251, 503, 380), rim=(382, 309, 502, 309)), dict(box=(523, 250, 645, 380), rim=(524, 309, 644, 310))),
    done=(dict(box=(386, 246, 506, 380), rim=(387, 304, 505, 304)), dict(box=(526, 246, 645, 380), rim=(527, 304, 644, 304))))


def rng(*key):
    """Independent deterministic stream for any tuple of ints/strings."""
    h = 2166136261
    for ch in '|'.join(map(str, key)).encode():
        h = ((h ^ ch) * 16777619) & 0xffffffff
    return np.random.default_rng(h)


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def load_rgba(path):
    a = np.asarray(Image.open(path).convert('RGBA')).astype(np.float32) / 255
    a = a.copy(); a[..., :3] *= a[..., 3:]
    return a


def over(dst, src):
    return src + dst * (1 - src[..., 3:])


def light(P):
    """HDR emission (H,W,3) -> premultiplied RGBA. alpha = max channel, so no dark fringe on any background."""
    c = 1 - np.exp(-np.maximum(P, 0))
    return np.dstack([c, c.max(-1)]).astype(np.float32)


def on_bg(P, bg):
    return P[..., :3] + (1 - P[..., 3:]) * (np.array(bg, np.float32) / 255)


NORM = 1.043            # final body-size normalisation for working + searching (they were drawn ~6% smaller than idle/waiting/done)


def _box(ax, ay, bx, by):
    """Source crop (1024 px) whose resize to 512 scales by NORM and maps 512-px point (ax, ay) to (bx, by)."""
    w = 1024 / NORM; x0, y0 = 2 * (ax - bx / NORM), 2 * (ay - by / NORM); return x0, y0, x0 + w, y0 + w


# lowest pixel of both states lands on y=473 like waiting/done; working also slides left so its margins are equal
FINAL_BOX = dict(working=_box(254, 463, 255.5, 473), searching=_box(256, 458, 256, 473))


def final_xy(state, x, y):
    """512-px output position of a 512-px position in the un-normalised frame."""
    b = FINAL_BOX.get(state); return (x, y) if b is None else ((x - b[0] / 2) * NORM, (y - b[1] / 2) * NORM)


def down512(P, size=512, box=None):
    """Premultiplied Lanczos downsample. box = source crop, so scaling up and downsampling are ONE resample (no extra blur)."""
    ch = [np.asarray(Image.fromarray(P[..., i].astype(np.float32), 'F').resize((size, size), Image.LANCZOS, box=box)) for i in range(4)]
    return straight8(np.dstack(ch))


def straight8(P):
    a = np.clip(P[..., 3:], 0, 1)
    rgb = np.where(a > 1 / 510, P[..., :3] / np.maximum(a, 1e-4), 0)
    return np.uint8(np.clip(np.dstack([rgb, a]), 0, 1) * 255 + .5)


def wblur(im, w, s):
    """Normalised (masked) gaussian blur."""
    n = cv2.GaussianBlur(im * (w[..., None] if im.ndim == 3 else w), (0, 0), s)
    d = cv2.GaussianBlur(w, (0, 0), s) + 1e-5
    return n / (d[..., None] if im.ndim == 3 else d)


class Eye:
    """One lid rig. Works in a crop rotated so the rest rim is horizontal; pixels are never resampled back:
    all fields are evaluated analytically at the original pixel grid."""
    PAD = 14
    CLOSED_GAP = 11.0     # px of shaded globe left under the rim when shut (reads as the lid seam)
    OVER = 3.0           # lid shell is this much larger than the globe

    def __init__(s, rgb, box, rim, key):
        x0, y0, x1, y1 = box; p = s.PAD
        s.sl = (slice(y0 - p, y1 + p), slice(x0 - p, x1 + p))
        s.src = src = rgb[s.sl].astype(np.float32); lum = src @ LUM
        H, W = lum.shape
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32); xx += x0 - p; yy += y0 - p
        s.th = th = np.arctan2(rim[3] - rim[1], rim[2] - rim[0])
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        u = (xx - cx) * np.cos(th) + (yy - cy) * np.sin(th); v = -(xx - cx) * np.sin(th) + (yy - cy) * np.cos(th)
        c0 = lambda x, y: -(x - cx) * np.sin(th) + (y - cy) * np.cos(th)
        v0 = (c0(rim[0], rim[1]) + c0(rim[2], rim[3])) / 2

        # silhouette: bright ivory/globe, holes (pupil, rim line) closed
        m = (lum > .36).astype(np.uint8)
        m = cv2.morphologyEx(np.pad(m, 20), cv2.MORPH_CLOSE, cv2.getStructuringElement(2, (9, 9)))[20:-20, 20:-20]
        n, lab, st, _ = cv2.connectedComponentsWithStats(m)
        m = (lab == 1 + np.argmax(st[1:, 4])).astype(np.uint8)
        cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        m = cv2.drawContours(np.zeros_like(m), cs, -1, 1, -1)
        c = max(cs, key=len)[:, 0].astype(np.float32)
        cu = u[c[:, 1].astype(int), c[:, 0].astype(int)]; cv_ = v[c[:, 1].astype(int), c[:, 0].astype(int)]
        u0, vc = (cu.min() + cu.max()) / 2, (cv_.min() + cv_.max()) / 2
        s.a, s.b = float(np.ptp(cu) / 2), float(np.ptp(cv_) / 2); s.u0, s.vc = float(u0), float(vc)
        sd = cv2.distanceTransform(m, cv2.DIST_L2, 5) - cv2.distanceTransform(1 - m, cv2.DIST_L2, 5)
        edge = cv2.GaussianBlur(sd, (0, 0), 1.2)             # signed px inside the real silhouette

        # rest rim: first drop below 78% of the lid level, scanning down in the lid frame
        M = np.float32([[np.cos(th), -np.sin(th), 0], [np.sin(th), np.cos(th), 0]])
        us = np.arange(-.93 * s.a, .93 * s.a, 1.) + u0; vs = np.arange(v0 - 16, v0 + 9, .25)
        U, V = np.meshgrid(us, vs); X = cx + U * np.cos(th) - V * np.sin(th); Y = cy + U * np.sin(th) + V * np.cos(th)
        col = cv2.remap(lum, (X - x0 + p).astype(np.float32), (Y - y0 + p).astype(np.float32), cv2.INTER_CUBIC)
        ref = np.median(col[:24], 0); hit = col < .80 * ref
        rv = np.where(hit.any(0), vs[np.argmax(hit, 0)], np.nan); t = (us - u0) / s.a
        ok = np.isfinite(rv)
        for _ in range(6):
            P = np.polynomial.polynomial.polyfit(t[ok], rv[ok], 4); r = np.polynomial.polynomial.polyval(t, P) - rv
            ok = np.isfinite(rv) & (np.abs(r) < max(1.0, 2 * np.nanmedian(np.abs(r))))
        s.rimpoly = P; s.rim_used = float(ok.mean())
        dc = cv_ - np.polynomial.polynomial.polyval(np.clip((cu - u0) / s.a, -1.03, 1.03), P)
        def wid(sg, lo, hi):
            z = (sg * (cu - u0) > 0) & (dc > lo) & (dc < hi); return np.median(np.abs(cu[z] - u0))
        s.hang = ho = [float(np.clip(wid(g, -8, -4) - wid(g, 5, 9) - .4, s.OVER, 5)) for g in (-1, 1)]
        ovf = lambda nx_, d_: s.OVER + (ho[0] + (ho[1] - ho[0]) * smooth(-.5, .5, nx_) - s.OVER) * np.exp(-(np.maximum(d_, 0) / (.6 * s.b))**2)
        # lid-shell outline: Fourier radius fitted to real lid edge above + pushed-out globe edge below, corner zone bridged
        ps = np.arctan2(cv_ - vc, cu - u0); rc = np.hypot(cu - u0, cv_ - vc) + np.where(dc > 0, ovf((cu - u0) / s.a, dc), 0)
        four = lambda q: np.stack([np.ones_like(q)] + [f(k * q) for k in range(1, 6) for f in (np.cos, np.sin)], -1)
        w = ((dc < -5) | (dc > 6)).astype(float); base = w
        for _ in range(10):
            fc = np.linalg.lstsq(four(ps) * w[:, None], rc * w, rcond=None)[0]; e = four(ps) @ fc - rc; w = base / (1 + (e / 1.2)**2)
        psi = np.arctan2(v - vc, u - u0); rho = np.hypot(u - u0, v - vc) + 1e-3; rs = (four(psi) @ fc).astype(np.float32)
        rr = rho / rs; nx, ny = (u - u0) / rs, (v - vc) / rs; s.nx, s.ny = nx, ny; s.shell = rs - rho
        s.r0 = r0 = np.polynomial.polynomial.polyval(np.clip((u - u0) / s.a, -1.03, 1.03), P).astype(np.float32); s.v = v
        d0 = v - r0                                          # signed px below rest rim

        # pupil (dark, not touching the outside)
        dk = ((lum < .30) & (d0 > 2.5) & (edge > 2)).astype(np.uint8)
        dk = cv2.morphologyEx(dk, cv2.MORPH_OPEN, cv2.getStructuringElement(2, (7, 7)))
        n, lab, st, _ = cv2.connectedComponentsWithStats(dk)
        s.pupil = lab == 1 + np.argmax(st[1:, 4])
        hc, _ = cv2.findContours(s.pupil.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        s.pupil = cv2.fillConvexPoly(np.zeros(lum.shape, np.uint8), cv2.convexHull(np.vstack(hc)), 1) > 0
        pd = cv2.dilate(s.pupil.astype(np.uint8), np.ones((7, 7))) > 0

        # low-frequency shading of lid and globe; dome model = ellipse-normal polynomial fitted to both
        lidm = (d0 < -7) & (edge > 5) & (lum > .5); gm = (d0 > 8) & (edge > 5) & ~pd & (lum > .5)
        gl = np.median(lum[gm]); gm &= lum < gl * 1.07       # drop window highlights
        q_ = np.minimum(1, .99 / np.maximum(rr, 1e-3)); ex, ey = nx * q_, ny * q_; er = np.minimum(rr, .99)
        nz = np.sqrt(1 - er**2)
        B = np.stack([np.ones_like(nx), ex, ey, nz, ex * ey, ey**2, nz**2, er**6], -1)
        lg = float(np.median(lum[lidm]) / np.median(lum[gm])); hue = np.median(src[lidm] / lum[lidm][:, None], 0)
        fm = lidm | gm; tgt = np.where(gm, lum * lg, lum); wt = np.where(lidm, 1., .6)[fm]
        co = np.linalg.lstsq(B[fm] * wt[:, None], tgt[fm] * wt, rcond=None)[0]; S = (B @ co).astype(np.float32)
        lm = lidm.astype(np.float32); res = wblur(lum - S, lm, 5.)
        S = (S + res * np.clip(cv2.GaussianBlur(lm, (0, 0), 9) * 2, 0, 1))[..., None] * hue   # real shading on the real lid
        s.S = S * ((1 - .17 * smooth(-.1, 1., ny)) * (1 - .10 * smooth(.72, 1., rr) * smooth(-.3, .2, ny)))[..., None]  # matte leather turning away from the key light

        # edge coverage from the picture itself (keeps fur strands that cross the eye)
        out = (edge < -5).astype(np.float32); fur = wblur(src, out * (lum < .3), 5.); fl = fur @ LUM
        A = np.clip((lum - fl - .06) / np.maximum(s.S @ LUM * .90 - fl - .06, .1), 0, 1); Ai = np.where(edge > -11, A, 0)
        A = np.maximum(A, smooth(4.5, 8., edge)); A[edge < -9] = 0
        A = np.where(pd & (edge > 1.5), 1, A)
        C, Sn = np.cos(th), np.sin(th); k = np.clip(1 - ovf(nx, d0) / rho, 0, 1)
        gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))
        cX = cx + u0 * C - vc * Sn - x0 + p; cY = cy + u0 * Sn + vc * C - y0 + p
        A2 = cv2.remap(A.astype(np.float32), (cX + (gx - cX) * k).astype(np.float32), (cY + (gy - cY) * k).astype(np.float32), cv2.INTER_LINEAR)
        A3 = smooth(-1.5, 1.5, s.shell)
        w1 = smooth(-10, -6, d0) * (1 - smooth(9, 16, d0)); w2 = smooth(0, 6, d0)
        s.A = (A * (1 - w2) + np.where(s.shell > -3, np.minimum(A2, np.maximum(A3, Ai)), A2 * Ai) * w2) * (1 - w1) + np.maximum(A3, Ai) * w1; A = np.maximum(Ai, s.A)
        bgm = smooth(0, .25, A); s.B = src * (1 - bgm[..., None]) + fur * bgm[..., None]

        # closed rim = lower shell outline per column, lifted by the seam gap
        q = np.linspace(-np.pi / 2, 3 * np.pi / 2, 1441)[:-1]; rq = four(q) @ fc; xq, yq = rq * np.cos(q), rq * np.sin(q)
        i0, i1 = np.argmin(xq), np.argmax(xq); lo = np.arange(min(i0, i1), max(i0, i1) + 1); o = np.argsort(xq[lo])
        vb = vc + np.interp(u - u0, xq[lo][o], yq[lo][o]); nn = np.clip((u - u0) / s.a, -1, 1)
        s.r1 = (vb - (s.CLOSED_GAP + s.OVER) * np.sqrt(1 - nn**2)).astype(np.float32); s.nn = nn

        # measured rim cross-section (ratio to dome shading above, to clean globe below)
        cen = (np.abs(s.nn) < .8) & ~pd
        s.pd_ = np.arange(-9, 10, .5); prof = []
        gcl = np.median(lum[gm]); Sl = s.S @ LUM
        for dd in s.pd_:
            z = cen & (np.abs(d0 - dd) < .6)
            prof.append(np.median((lum / np.where(d0 < 0, Sl, gcl))[z]) if z.any() else 1)
        s.prof = np.array(prof)
        s.up = np.where(s.pd_ <= 0, np.clip(s.prof, .3, 1.03), s.prof[s.pd_ <= 0][-1])
        s.dn = np.where(s.pd_ >= 0, np.clip(s.prof, .45, 1.), 1)

        # leather grain: high-pass of the real lid, mirror-tiled in rolled lid coordinates
        hp = np.where(lidm, lum / np.maximum(wblur(lum, lm, 3.), .05), 1)
        gv, gu = int(round(.36 * s.b)), int(round(.9 * s.a))
        U, V = np.meshgrid(u0 + np.arange(gu) - gu / 2, v0 - 9 - gv + np.arange(gv))
        X = cx + U * np.cos(th) - V * np.sin(th); Y = cy + U * np.sin(th) + V * np.cos(th)
        g = cv2.remap(hp.astype(np.float32), (X - x0 + p).astype(np.float32), (Y - y0 + p).astype(np.float32), cv2.INTER_CUBIC)
        g = g / g.mean(0, keepdims=True); g = g / g.mean(1, keepdims=True); g = np.clip(g, .93, 1.07); g = np.hstack([g, g[:, ::-1]]); s.grain = np.tile(np.vstack([g, g[::-1]]), (1, 1))
        s.ph = np.arcsin(np.clip(ny / np.maximum(np.sqrt(np.clip(1 - nx**2, 0, 1)), .12), -1, 1))
        s.phr = float(np.arcsin(np.clip((P[0] - vc) / s.b, -1, 1)))
        s.geom = dict(centre=[round(float(cx + u0 * np.cos(th) - vc * np.sin(th)), 1), round(float(cy + u0 * np.sin(th) + vc * np.cos(th)), 1)],
                      semi_axes=[round(s.a, 1), round(s.b, 1)], tilt_deg=round(float(np.degrees(th)), 2),
                      rim_poly_lidframe=[round(float(z), 3) for z in P], rim_columns_used=round(s.rim_used, 2), corner_overhang=[round(z, 1) for z in s.hang],
                      pupil_box=[int(z) for z in (xx[s.pupil].min(), yy[s.pupil].min(), xx[s.pupil].max(), yy[s.pupil].max())],
                      box=list(box), rim_seed=list(rim))

    def render(s, m):
        """Opaque RGB crop at closure m (0 = untouched master pixels)."""
        if m <= 0: return s.src
        r = s.r0 + (s.r1 - s.r0) * m
        d = s.v - r
        cov = np.clip(.5 - d / 1.2, 0, 1)[..., None]
        phm = np.arcsin(np.clip(np.sin(s.phr) + (.96 - np.sin(s.phr)) * m, -1, 1))
        gy = (s.ph - (phm - s.phr)) * s.b; gx = np.arcsin(np.clip(s.nx, -1, 1)) * s.a + .31 * s.grain.shape[1]
        gh, gw = s.grain.shape
        g = cv2.remap(s.grain, (gx % gw).astype(np.float32), (gy % gh).astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
        g = 1 + 1.45 * (g - 1) * np.clip(np.sqrt(np.clip(1 - s.nx**2 - s.ny**2, 0, 1)) * 1.6, 0, 1)
        lid = s.S * (g * np.interp(d, s.pd_, s.up))[..., None]
        lid = lid * s.A[..., None] + s.B * (1 - s.A[..., None])
        # contact shadow on the globe: measured line plus a soft cast shadow
        inside = smooth(0, .5, s.A)
        sh = (1 - (1 - np.interp(d, s.pd_, s.dn)) * (1 - .45 * s.nn**2)) * (1 - .22 * np.exp(-np.maximum(d, 0) / 5))
        # shut: what shows under the rim is the tucked leather fold, in the lid's shadow (never bright sclera)
        t = smooth(.7, 1, m)
        under = s.src * (1 - t * s.A[..., None]) + s.S * .80 * (t * s.A)[..., None]
        globe = under * (1 - (1 - sh) * inside)[..., None]
        return globe * (1 - cov) + lid * cov


class State:
    def __init__(s, name):
        s.name = name
        s.master = load_rgba(R + f'art/{name}_master.png')
        s.eyes = [Eye(s.master[..., :3], e['box'], e['rim'], (name, i)) for i, e in enumerate(EYES[name])]
        s.meta = json.load(open(R + f'art/{name}_charm.json')); s._plate = None

    def _charm(s, deg):
        """Plate + regenerated shadow + charm rotated about the bail. deg > 0 swings the star to viewer-right."""
        if s._plate is None:
            s._plate = load_rgba(R + f'art/{s.name}_plate.png'); s._ch = load_rgba(R + f'art/{s.name}_charm.png')
        px, py = s.meta['pivot']; sh = s.meta['shadow']
        M = cv2.getRotationMatrix2D((px, py), deg, 1)
        ch = s._ch if deg == 0 else np.clip(cv2.warpAffine(s._ch, M, (1024, 1024), flags=cv2.INTER_CUBIC), 0, 1)
        dx, dy = sh['offset']; a = cv2.GaussianBlur(np.roll(ch[..., 3], (dy, dx), (0, 1)), (0, 0), sh['sigma']) * sh['strength']
        P = s._plate.copy(); P[..., :3] *= 1 - a[..., None]
        return over(P, ch)

    def frame(s, lids=(0, 0), charm=None):
        P = s.master.copy() if charm is None else s._charm(charm)
        for e, m in zip(s.eyes, lids):
            if m > 0: P[e.sl][..., :3] += e.render(m) - e.src   # delta: the two crops may overlap
        return P


load_state = State


# ---------- encoding ----------
def quant_alpha(f, levels=14, lo=3):
    """Coarser alpha for glow frames: WebP codes alpha losslessly, so smooth falloffs dominate the size otherwise."""
    a = f[..., 3].astype(np.float32); b = np.round((np.round(np.sqrt(a / 255) * levels) / levels)**2 * 255)   # finer steps where glow is faint
    b[a < lo] = 0; b[a >= 250] = 255
    o = f.copy(); o[..., 3] = np.clip(b, 0, 255); o[o[..., 3] == 0] = 0
    return o


def encode(frames, durs, out, q=75, m=6, extra=()):
    """frames: straight uint8 RGBA; durs: ms; q: int or per-frame list. Animated lossy WebP through img2webp, loop 0."""
    qs = [q] * len(frames) if np.isscalar(q) else list(q)
    d = tempfile.mkdtemp(); cmd = ['img2webp', '-loop', '0', *extra]
    for i, (f, t) in enumerate(zip(frames, durs)):
        Image.fromarray(f).save(f'{d}/{i:04d}.png', compress_level=1)
        cmd += ['-lossy', '-q', str(qs[i]), '-m', str(m), '-d', str(t), f'{d}/{i:04d}.png']
    subprocess.run(cmd + ['-o', out], check=True, capture_output=True); shutil.rmtree(d)
    return os.path.getsize(out)


def encode_static(frame, out, q=88):
    d = tempfile.mkdtemp(); Image.fromarray(frame).save(f'{d}/a.png')
    subprocess.run(['cwebp', '-quiet', '-q', str(q), '-alpha_q', '100', '-m', '6', f'{d}/a.png', '-o', out], check=True); shutil.rmtree(d)
    return os.path.getsize(out)


def at_ms(du, ms):
    """Index of the decoded frame showing at time ms."""
    return int(np.searchsorted(np.cumsum(du), ms, 'right'))


def decode(path):
    im = Image.open(path); fr = []; du = []
    for i in range(getattr(im, 'n_frames', 1)):
        im.seek(i); im.load(); fr.append(np.asarray(im.convert('RGBA'))); du.append(im.info.get('duration', 0))
    return fr, du, im.info.get('loop')


DARK, LIGHT = (29, 34, 40), (240, 240, 242)


def comp8(f, bg):
    a = f[..., 3:] / 255.
    return np.uint8(f[..., :3] * a + np.array(bg) * (1 - a) + .5)
