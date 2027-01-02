"""v2 Obsidian Outlaw idle: white leather upper eyelids + procedural natural blink.

Built from the approved 1024 still (refs/obsidian-approved-1024.png). No generated-video
frames are used in v2. The glossy porcelain upper lids are re-materialized locally as matte
white leather with very fine grain; the eyeballs below the lid line are left untouched.
A short natural-speed blink is rendered by advancing the lower lid margin over the eyeball.
"""
import os, sys, json, math
import numpy as np
import cv2
from PIL import Image

ROOT = '/path/to/outlaw-anim-preview'
V2 = ROOT + '/work/v2'
os.makedirs(V2 + '/frames1024', exist_ok=True)
os.makedirs(V2 + '/frames512', exist_ok=True)
SRC = ROOT + '/refs/obsidian-approved-1024.png'
DARKRGB = np.array([29, 34, 40], np.float32)

# ---------- eye geometry at 1024 ----------
EYES = {
    'L': dict(cx=387.06, cy=534.61, rx=112.025, ry=116.905,
              rest=(3.17442039e-04, -2.58163985e-01, 5.53363788e+02)),
    'R': dict(cx=638.67, cy=533.48, rx=110.525, ry=118.545,
              rest=(4.01872467e-04, -5.06239833e-01, 6.59629687e+02)),
}

# radial matte diffuse profile of a white leather dome (luminance 0..255)
_R = np.array([0.00, 0.20, 0.35, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90, 0.93, 0.96, 0.98, 0.99, 1.00, 1.015, 1.04])
_Y = np.array([226.0, 226.0, 225.0, 224.0, 223.2, 221.8, 220.0, 217.0, 212.5, 205.5, 195.0, 180.0, 168.0, 150.0, 133.0, 118.0, 92.0, 55.0, 22.0])

# rolled-lid edge shading (multiplier by vertical distance d in px above the moving margin)
_ROLL_D = np.array([-1.0, 0.0, 0.5, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 14.0])
_ROLL_V = np.array([0.26, 0.32, 0.40, 0.50, 0.64, 0.75, 0.84, 0.885, 0.92, 0.957, 0.98, 0.994, 1.0])

TINT = np.array([1.009, 1.000, 0.984], np.float32)   # gentle warm ivory-white leather, stays white

# At full closure the upper lid margin meets the lower rim at a soft contact seam (~75% of the
# way to the ellipse bottom). The remaining lower crescent is the original lower eye rim.
CLOSE_AT = 0.75


def load_src():
    im = cv2.imread(SRC, cv2.IMREAD_UNCHANGED)
    assert im is not None and im.shape == (1024, 1024, 4), None if im is None else im.shape
    bgra = im.astype(np.float32)
    rgb = bgra[..., :3][..., ::-1].copy()
    a = bgra[..., 3].copy()
    return rgb, a


def make_grain(shape=(1024, 1024), seed=32801):
    """Very fine, low-amplitude leather grain: micro pores + slightly larger soft pebble mottling."""
    rng = np.random.default_rng(seed)
    n1 = rng.standard_normal(shape).astype(np.float32)
    fine = cv2.GaussianBlur(n1, (0, 0), sigmaX=0.62, sigmaY=0.62)
    fine /= fine.std()
    n2 = rng.standard_normal(shape).astype(np.float32)
    g2 = cv2.GaussianBlur(n2, (0, 0), 1.35)
    g2b = cv2.GaussianBlur(n2, (0, 0), 3.4)
    pebble = g2 / g2.std() - g2b / g2b.std()
    pebble /= pebble.std()
    n3 = rng.standard_normal(shape).astype(np.float32)
    mott = cv2.GaussianBlur(n3, (0, 0), 9.0)
    mott /= mott.std()
    grain = 2.15 * fine + 1.25 * pebble + 0.40 * mott
    cg = rng.standard_normal(shape).astype(np.float32)
    cg = cv2.GaussianBlur(cg, (0, 0), 0.7)
    cg /= cg.std()
    chroma = 0.55 * cg
    return grain.astype(np.float32), chroma.astype(np.float32)


class Renderer:
    def __init__(self):
        self.rgb0, self.alpha = load_src()
        self.grain, self.chroma = make_grain()
        self.eyes = {}
        yy, xx = np.mgrid[0:1024, 0:1024].astype(np.float32)
        for k, e in EYES.items():
            cx, cy, rx, ry = e['cx'], e['cy'], e['rx'], e['ry']
            dx = xx - cx
            dy = yy - cy
            u = dx / rx
            v = dy / ry
            r = np.sqrt(u * u + v * v)
            inside_x = np.abs(dx) < rx
            bot = np.where(inside_x, cy + ry * np.sqrt(np.clip(1.0 - (dx / rx) ** 2, 0.0, 1.0)), -1e9).astype(np.float32)
            a, b, c = e['rest']
            rest = (a * xx * xx + b * xx + c).astype(np.float32)
            close = (bot + 1.5).astype(np.float32)
            baseY = np.interp(r, _R, _Y).astype(np.float32)
            dirf = (1.0 + 0.034 * (-v) + 0.010 * (-u)).astype(np.float32)
            self.eyes[k] = dict(u=u, v=v, r=r, rest=rest, close=close, baseY=baseY, dirf=dirf, bot=bot)
        self.yy, self.xx = yy, xx

    def render(self, s):
        """Return straight RGB float32 (1024,1024,3). s=0 rest, s=1 fully closed."""
        out = self.rgb0.copy()
        for k, d in self.eyes.items():
            g = s * CLOSE_AT
            b_s = (1.0 - g) * d['rest'] + g * d['close']
            cx = EYES[k]['cx']; rx = EYES[k]['rx']
            x0 = int(math.floor(cx - rx - 3)); x1 = int(math.ceil(cx + rx + 3))
            y0 = 400; y1 = 670
            ys = self.yy[y0:y1, x0:x1]
            r = d['r'][y0:y1, x0:x1]
            u = d['u'][y0:y1, x0:x1]
            v = d['v'][y0:y1, x0:x1]
            bs = b_s[y0:y1, x0:x1]
            c_ell = np.clip((1.0 - r) * 113.0 + 0.5, 0.0, 1.0)
            c_ell = c_ell * c_ell * (3 - 2 * c_ell)
            c_b = np.clip(0.5 + (bs - ys), 0.0, 1.0)
            c = c_ell * c_b
            if not np.any(c > 0):
                continue
            dist_above = bs - ys
            roll = np.interp(dist_above, _ROLL_D, _ROLL_V).astype(np.float32)
            grain = self.grain[y0:y1, x0:x1]
            chroma = self.chroma[y0:y1, x0:x1]
            baseY = d['baseY'][y0:y1, x0:x1] * d['dirf'][y0:y1, x0:x1]
            Y = baseY * roll + grain * (0.30 + 0.70 * roll)
            tex = np.empty(Y.shape + (3,), np.float32)
            for ch in range(3):
                tex[..., ch] = Y * TINT[ch] + (chroma * (0.5 if ch != 1 else -0.15)) * roll
            tex = np.clip(tex, 0.0, 255.0)
            orig = self.rgb0[y0:y1, x0:x1]
            below = (ys - bs)
            if s > 0:
                shadow = 1.0 - (0.34 * s) * np.exp(-np.clip(below, 0, None) / 3.6)
                wsh = (1.0 - c_b) * np.clip((1.0 - r) * 113.0 + 0.5, 0.0, 1.0)
                shaded = orig * (1.0 - wsh[..., None] * (1.0 - shadow[..., None]))
            else:
                shaded = orig
            cc = c[..., None]
            out[y0:y1, x0:x1] = shaded * (1.0 - cc) + tex * cc
        return out

    def rgba8(self, rgb):
        return np.dstack([np.clip(rgb + 0.5, 0, 255), self.alpha]).astype(np.uint8)


def to_dark(rgb, alpha, bg=DARKRGB):
    a = alpha[..., None] / 255.0
    return np.clip(rgb * a + bg * (1 - a) + 0.5, 0, 255).astype(np.uint8)


if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) > 1 else 'rest'
    R = Renderer()
    if mode == 'rest':
        rgb = R.render(0.0)
        rgba = R.rgba8(rgb)
        Image.fromarray(rgba, 'RGBA').save(V2 + '/leather_rest_1024.png')
        rgb0, a = R.rgb0, R.alpha
        Image.fromarray(to_dark(rgb0, a), 'RGB').save(V2 + '/before_rest_dark.png')
        Image.fromarray(to_dark(rgb, a), 'RGB').save(V2 + '/after_rest_dark.png')
        print('saved rest; changed pixels vs approved:', int((np.abs(rgb - rgb0).max(axis=2) > 0.5).sum()))
        for k, e in R.eyes.items():
            m = (e['r'] < 0.97) & (R.yy < e['rest'] - 1)
            Yb = 0.2126 * rgb0[..., 0] + 0.7152 * rgb0[..., 1] + 0.0722 * rgb0[..., 2]
            Ya = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
            print(k, 'rest lid n', int(m.sum()), 'Y before min/med/p99/max', [round(float(np.percentile(Yb[m], p)), 1) for p in (0, 50, 99, 100)], 'after', [round(float(np.percentile(Ya[m], p)), 1) for p in (0, 50, 99, 100)])
