"""Apricot Outlaw animation core. Deterministic, local: numpy / OpenCV / Pillow only.

Internal image format: float32 premultiplied RGBA, 0..1, 1024x1024, RGB order.
  load_state(s)              -> State (plate, eye rigs)
  State.frame(lids)          -> premultiplied frame; lids=(viewer-left, viewer-right) closure 0..1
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

# Hand-read seeds (1024 px): box of lid+globe, and the two outer corners of the resting lid rim.
EYES = dict(
    idle=(dict(box=(368, 297, 532, 455), rim=(369, 379, 530, 369)), dict(box=(559, 300, 712, 456), rim=(560, 372, 710, 371))),
    working=(dict(box=(543, 267, 654, 386), rim=(544, 326, 652, 334)), dict(box=(670, 284, 792, 402), rim=(671, 339, 790, 352))),
    searching=(dict(box=(434, 281, 552, 418), rim=(435, 342, 550, 351)), dict(box=(570, 300, 711, 440), rim=(572, 358, 709, 380))),
    waiting=(dict(box=(460, 288, 590, 424), rim=(461, 348, 587, 369)), dict(box=(611, 316, 752, 451), rim=(612, 370, 750, 399))),
    done=(dict(box=(408, 277, 550, 414), rim=(409, 350, 548, 338)), dict(box=(573, 280, 706, 415), rim=(574, 341, 706, 347))))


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


# body-size normalisation: state -> (scale, 512-px source point, 512-px target point). Source point = bottom centre of the feet.
NORM = dict(idle=(.97, (256, 481), (256, 473)), working=(1.035, (256.5, 441), (257, 471)), searching=(1.05, (258, 461), (256, 473)), waiting=(1.055, (260, 461), (258, 473)), done=(1., (255, 471), (256, 473)))


def _box(k, a, b):
    """Source crop (1024 px) whose resize to 512 scales by k and maps 512-px point a to b."""
    w = 1024 / k; x0, y0 = 2 * (a[0] - b[0] / k), 2 * (a[1] - b[1] / k); return x0, y0, x0 + w, y0 + w


FINAL_BOX = {s: _box(*v) for s, v in NORM.items()}


def final_xy(state, x, y):
    """512-px output position of a 512-px position in the un-normalised frame."""
    b = FINAL_BOX[state]; k = NORM[state][0]; return (x - b[0] / 2) * k, (y - b[1] / 2) * k


def down512(P, size=512, box=None):
    """Premultiplied Lanczos downsample. box = source crop, so scaling and downsampling are ONE resample (no extra blur)."""
    if box is not None:
        p = 64; P = cv2.copyMakeBorder(P.astype(np.float32), p, p, p, p, cv2.BORDER_CONSTANT, value=(0, 0, 0, 0)); box = tuple(v + p for v in box)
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
    """One lid rig for apricot's smooth felt lids. The painted upper lid, its outline and the cap edge over it are never touched:
    the lid is only EXTENDED downwards over the painted globe, in its own colour (column by column) with its own felt grain.
    Lid, fur and globe are separated by chroma (r-b), because lid and fur have the same luminance."""
    PAD = 16
    GAP = 7.0            # px of tucked fold left under the rim when shut (reads as the closed seam)
    OVER = 2.4           # the lid shell is this much larger than the globe

    def __init__(s, rgb, box, rim, key):
        x0, y0, x1, y1 = box; p = s.PAD; s.sl = (slice(y0 - p, y1 + p), slice(x0 - p, x1 + p))
        s.src = src = rgb[s.sl].astype(np.float32).copy(); lum = src @ LUM; ch = cv2.GaussianBlur(src[..., 0] - src[..., 2], (0, 0), .7)
        H, W = lum.shape; yy, xx = np.mgrid[0:H, 0:W].astype(np.float32); xx += x0 - p; yy += y0 - p
        s.th = th = float(np.arctan2(rim[3] - rim[1], rim[2] - rim[0])); C, Sn = np.cos(th), np.sin(th); cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        u = (xx - cx) * C + (yy - cy) * Sn; v = -(xx - cx) * Sn + (yy - cy) * C; s.v = v
        seed = [((x - cx) * C + (y - cy) * Sn, -(x - cx) * Sn + (y - cy) * C) for x, y in (rim[:2], rim[2:])]; uL, uR = seed[0][0], seed[1][0]; v0 = (seed[0][1] + seed[1][1]) / 2
        # globe = bright, weakly saturated pixels below the rim line; its convex hull closes the pupil, its contour is fitted by a low-order Fourier radius
        sat = cv2.GaussianBlur((src[..., 0] - src[..., 2]) / np.maximum(src[..., 0], .1), (0, 0), .6)
        m = ((sat < .47) & (lum > .34) & (v > v0 - 14) & (u > uL - 3) & (u < uR + 3) & (v < (y1 - y0) / 2 + 8)).astype(np.uint8); m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((3, 3)))
        dk = ((ch < .22) & (lum < .30) & (v > v0 - 4) & (u > uL) & (u < uR) & (v < (y1 - y0) / 2)).astype(np.uint8); dk = cv2.morphologyEx(dk, cv2.MORPH_OPEN, cv2.getStructuringElement(2, (9, 9)))      # pupil
        m = cv2.morphologyEx(m | dk, cv2.MORPH_CLOSE, np.ones((3, 3)))
        n, lab, st, _ = cv2.connectedComponentsWithStats(m); m = (lab == 1 + np.argmax(st[1:, 4])).astype(np.uint8); hc = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0]
        m = cv2.fillConvexPoly(np.zeros_like(m), cv2.convexHull(np.vstack(hc)), 1); s.globe = m > 0
        c = max(cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0], key=len)[:, 0]; cu, cv_ = u[c[:, 1], c[:, 0]], v[c[:, 1], c[:, 0]]
        # rest rim: where orange ends, scanning down in the lid frame
        us = np.arange(uL + 5, uR - 5, 1.); vs = np.arange(v0 - 18, v0 + 12, .25); U, V = np.meshgrid(us, vs); X = cx + U * C - V * Sn - x0 + p; Y = cy + U * Sn + V * C - y0 + p
        col = cv2.remap(ch, X.astype(np.float32), Y.astype(np.float32), cv2.INTER_LINEAR); hit = col < .5 * np.median(col[:16], 0); rv = np.where(hit.any(0), vs[np.argmax(hit, 0)], np.nan)
        u0, a = (uL + uR) / 2, (uR - uL) / 2; t = (us - u0) / a; ok = np.isfinite(rv); PF = np.polynomial.polynomial
        for _ in range(6): P = PF.polyfit(t[ok], rv[ok], 4); r = PF.polyval(t, P) - rv; ok = np.isfinite(rv) & (np.abs(r) < max(1., 2.5 * np.nanmedian(np.abs(r))))
        nn = (u - u0) / a; s.nn = np.clip(nn, -1, 1); s.r0 = r0 = PF.polyval(np.clip(nn, -.97, .97), P).astype(np.float32); s.rim_used = float(ok.mean())
        # shell below the rim: smooth fit of the lower globe contour pushed out by OVER, and by the painted lid overhang at the two corners
        vc = float(np.median(rv[ok])); low = cv_ > vc + 4; ps = np.arctan2(cv_ - vc, cu - u0); rc = np.hypot(cu - u0, cv_ - vc)
        four = lambda q: np.stack([np.ones_like(q)] + [np.cos(k * q) for k in range(1, 7)] + [np.sin(k * q) for k in (1, 2, 3)], -1); ps, rc = ps[low], rc[low]
        w = np.ones(len(ps))
        for _ in range(10): fc = np.linalg.lstsq(np.vstack([four(ps) * w[:, None], .02 * len(ps)**.5 * np.diag(np.r_[0, np.ones(9)])]), np.r_[rc * w, np.zeros(10)], rcond=None)[0]; w = 1 / (1 + ((four(ps) @ fc - rc) / 1.2)**2)
        h0, h1 = (float(np.clip(z, s.OVER, 8).item()) for z in (uR - u0 - four(np.array([.0])) @ fc, u0 - uL - four(np.array([np.pi])) @ fc)); s.hang = [round(h1, 1), round(h0, 1)]
        shr = lambda q: four(q) @ fc + s.OVER + (h0 - s.OVER) * np.exp(-(q / .55)**2) + (h1 - s.OVER) * np.exp(-((np.pi - q) / .55)**2)      # radius of the lid shell
        psi = np.arctan2(v - vc, u - u0); rho = np.hypot(u - u0, v - vc); R0 = shr(np.clip(psi, 0, np.pi)).astype(np.float32)
        s.shell = np.where(v > vc, R0 - rho, np.minimum(u - uL, uR - u)); s.rr = np.where(v > vc, rho / R0, 0)
        q = np.linspace(0, np.pi, 721); rq = shr(q); xq, yq = rq * np.cos(q), rq * np.sin(q); o = np.argsort(xq)
        vb = vc + np.interp(u - u0, xq[o], yq[o]); s.r1 = (vb - s.GAP * np.sqrt(1 - s.nn**2)).astype(np.float32); s.r1 = np.maximum(s.r1, r0); s.depth = float(yq.max())
        # lid colour per column, just above the rim's own shaded edge, smoothed along the lid; felt grain = high-pass of the painted lid, mirror-tiled
        d0 = v - r0; lidm = ((d0 < -7) & (d0 > -24) & (np.abs(nn) < .93) & (ch > .3)).astype(np.float32); ub = np.arange(-1, 1.001, .04); cc = []
        for q_ in ub: w = lidm * np.exp(-((nn - np.clip(q_, -.88, .88)) / .07)**2); cc.append((src * w[..., None]).sum((0, 1)) / w.sum())
        cc = np.array(cc); cc = np.stack([PF.polyval(ub, PF.polyfit(ub, cc[:, i], 4)) for i in range(3)], -1); s.col = np.stack([np.interp(nn, ub, cc[:, i]) for i in range(3)], -1).astype(np.float32)
        lm = ((d0 < -5) & (d0 > -34) & (np.abs(nn) < .75) & (ch > .3)).astype(np.float32); hp = np.where(lm > 0, lum / np.maximum(wblur(lum, lm, 3.), .05), 1)
        gu, gv = int(1.3 * a), 22; U, V = np.meshgrid(u0 - gu / 2 + np.arange(gu), np.arange(gv) - 32.); V = V + PF.polyval((U - u0) / a, P); X = cx + U * C - V * Sn - x0 + p; Y = cy + U * Sn + V * C - y0 + p
        g = np.clip(cv2.remap(hp.astype(np.float32), X.astype(np.float32), Y.astype(np.float32), cv2.INTER_CUBIC), .92, 1.08); g = g / g.mean(1, keepdims=True); g = np.hstack([g, g[:, ::-1]]); s.grain = np.vstack([g, g[::-1]]).astype(np.float32); s.u = u - u0
        # measured rim cross-section: shade of the lid just above the rim, shade of the globe just below it
        s.pd = np.arange(-9, 12.1, .5); cen = (np.abs(nn) < .8); pup = cv2.dilate(((lum < .33) & (d0 > 3) & s.globe).astype(np.uint8), np.ones((9, 9))) > 0; gw = cen & (d0 > 12) & (d0 < 22) & ~pup & s.globe; gl = np.median(lum[gw]); Sl = s.col @ LUM; pr = []
        for dd in s.pd: z = cen & ~pup & (np.abs(d0 - dd) < .6); pr.append(np.median((lum / np.where(dd < 0, Sl, gl))[z]) if z.any() else np.nan)
        pr = np.array(pr); s.prof = np.where(np.isfinite(pr), pr, 1); s.up = np.where(s.pd <= -1, np.clip(s.prof, .5, 1.05), .55); s.dn = np.where(s.pd >= 1, np.clip(s.prof, .45, 1), .55)
        s.pupil = ((lum < .33) & (d0 > 2) & (s.shell > 3)) & s.globe
        s.geom = dict(centre=[round(float(cx + u0 * C - vc * Sn), 1), round(float(cy + u0 * Sn + vc * C), 1)], half_width=round(float(a), 1), depth_below_rim=round(s.depth, 1), tilt_deg=round(float(np.degrees(th)), 2),
                      rim_poly_lidframe=[round(float(z), 3) for z in P], rim_columns_used=round(s.rim_used, 2), corner_overhang=s.hang, pupil_box=[int(z) for z in (xx[s.pupil].min(), yy[s.pupil].min(), xx[s.pupil].max(), yy[s.pupil].max())], box=list(box), rim_seed=list(rim))

    def render(s, m):
        """Opaque RGB crop at closure m (0 = untouched master pixels)."""
        if m <= 0: return s.src
        r = s.r0 + (s.r1 - s.r0) * m; d = s.v - r; d0 = s.v - s.r0
        cov = np.clip(.5 - d / 1.3, 0, 1); A = smooth(-.9, .9, s.shell)                       # lid coverage, shell coverage
        gh, gw = s.grain.shape; g = cv2.remap(s.grain, (s.u % gw).astype(np.float32), ((s.v - .8 * s.depth * m + 400) % gh).astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
        dn = np.clip(d0 / s.depth, 0, 1); dome = (1 - .20 * dn**1.3) * (1 - .30 * smooth(.80, 1.02, s.rr) * smooth(0, .3, dn))      # felt turning away from the key light
        warm = np.stack([np.ones_like(dn), 1 - .07 * dn, 1 - .16 * dn], -1)                 # shaded felt is redder, as on the painted lid's own edge
        up = np.interp(d, s.pd, s.up) ; lid = s.col * (g * dome * up)[..., None] * warm
        keep = (1 - smooth(-13, -4, d0))[..., None]; lid = s.src * keep + lid * (1 - keep)    # painted lid stays above the old rim edge
        # globe under the rim: measured contact line + soft cast shadow; when shut, the last sliver is the tucked felt fold
        sh = np.interp(d, s.pd, s.dn) * (1 - .20 * np.exp(-np.maximum(d, 0) / 6)); t = smooth(.72, 1, m); fold = s.col * warm * (dome * .80 * (1 - .18 * np.exp(-np.maximum(d, 0) / 2.5)))[..., None]
        under = s.src * (1 - (1 - sh) * smooth(-1, 1, s.shell))[..., None]; under = under * (1 - t) + (fold * A[..., None] + s.src * (1 - A[..., None])) * t
        o = under * (1 - cov)[..., None] + lid * cov[..., None]
        rim_sh = 1 - .30 * np.exp(-np.maximum(-s.shell, 0) / 2.2) * (s.shell < 0) * smooth(0, 8, d0) * np.clip(.5 - d / 6, 0, 1)      # soft contact line on the fur round the lowered lid
        o = o * A[..., None] + (s.src * rim_sh[..., None]) * (1 - A[..., None]); k = smooth(-13, -10, d0)[..., None]
        return np.clip(s.src * (1 - k) + o * k, 0, 1).astype(np.float32)


class State:
    """One state's still art. Base = art/<name>_plate.png."""
    def __init__(s, name):
        s.name = name
        s.plate = load_rgba(R + f'art/{name}_plate.png')
        s.eyes = [Eye(s.plate[..., :3], e['box'], e['rim'], (name, i)) for i, e in enumerate(EYES[name])]

    def frame(s, lids=(0, 0)):
        """The plate with only the eyelids changed; lids 0 = exact plate."""
        P = s.plate.copy()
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


def lock_alpha(F, S):
    """Where the renderer's alpha S did not move, keep frame 0's quantised alpha. Otherwise a change of alpha levels touches every fur edge and the whole picture is sent again."""
    A = S[0][..., 3].astype(int); a0 = F[0][..., 3]
    for f, s in zip(F[1:], S[1:]):
        m = np.abs(s[..., 3].astype(int) - A) <= 2; g = m & (f[..., 3] == 0) & (a0 > 0); f[g, :3] = s[g, :3]; f[..., 3] = np.where(m, a0, f[..., 3]); f[f[..., 3] == 0] = 0
    return F


def hold(F, qs):
    """img2webp skips pixels closer than max_diff(q) to the PREVIOUS input frame, so a slow fade is never re-sent and leaves a ghost line.
    Here every pixel keeps its last SENT value until it has drifted by more than max_diff(q): errors can no longer pile up. (q < 30 = whole body moving: no hold.)"""
    ref = F[0].copy(); out = [ref.copy()]
    for f, q in zip(F[1:], qs[1:]):
        v = (q / 100.) ** .5; md = 31 * (1 - v) + v; d = np.abs(f[..., :3].astype(np.float32) - ref[..., :3]).max(-1) * f[..., 3] / 255.
        m = (d > md) | (f[..., 3] != ref[..., 3]) | (q < 30); ref[m] = f[m]; out.append(ref.copy())
    return out


def encode(frames, durs, out, q=75, m=6, extra=('-sharp_yuv', '-kmin', '9990', '-kmax', '9999')):
    """frames: straight uint8 RGBA; durs: ms; q: int or per-frame list. Animated lossy WebP through img2webp, loop 0."""
    qs = [q] * len(frames) if np.isscalar(q) else list(q)
    frames = hold(frames, qs); d = tempfile.mkdtemp(); cmd = ['img2webp', '-loop', '0', *extra]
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
