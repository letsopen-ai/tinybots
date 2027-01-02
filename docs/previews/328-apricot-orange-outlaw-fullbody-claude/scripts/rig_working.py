"""working rig: anvil plate (hammer + bolt removed), character layer, arm+hammer shoulder rotation.

Arm, paw and hammer turn rigidly (weight 1). Inside the shoulder the angle fades to 0 through a harmonic weight field,
so the fur/rim stay one continuous surface: no cut edge, no exposed hole. Inverse map is solved on the displaced grid.
`python rig_working.py` rebuilds art/working_rig_*.png
"""
from animlib import *
from scipy.ndimage import distance_transform_edt
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve
from scipy.interpolate import LinearNDInterpolator

PIV = np.array([492., 462.])
HAM = np.float32([[150, 500], [262, 500], [262, 640], [239.5, 640], [239, 660], [237.5, 665], [230, 667.2], [219, 669.2], [204, 670.4], [193, 669.4], [184, 667], [177.5, 663.5], [174.5, 655], [150, 655]])
BOLT = np.float32([[231, 714], [266, 714], [243, 755.5], [269, 754.5], [212, 833], [228, 776], [206, 779]])
BACK = lambda x: 663.9 - .037 * (x - 176)                      # back edge of the anvil top, hidden by the hammer between x 176 and 239
yy, xx = np.mgrid[0:1024, 0:1024].astype(np.float32)


def poly(p, blur=.7, size=1024):
    m = np.zeros((size * 4, size * 4), np.uint8); cv2.fillPoly(m, [np.int32(np.round(np.array(p) * 4 * 16))], 255, cv2.LINE_AA, 4)
    m = cv2.resize(m, (size, size), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    return cv2.GaussianBlur(m, (0, 0), blur) if blur else m


def build():
    M = load_rgba(R + 'art/working_plate.png')
    top = np.where((xx > 170) & (xx < 244), BACK(xx) - 1.5, 655)
    anv = ((xx < 430) & (yy > top)).astype(np.float32); ham = poly(HAM, .6)
    char_m = np.maximum(1 - anv, ham); char = M * char_m[..., None]
    # --- anvil top under the hammer: rows unrolled along the back edge, bridged between clean strips left and right, real metal grain added
    sl = -.037; A = M * anv[..., None]
    Y = yy + sl * (xx - 176); un = cv2.remap(M, xx, Y, cv2.INTER_CUBIC)
    lo_ = un[:, 150:166].mean(1, keepdims=True); hi_ = un[:, 258:278].mean(1, keepdims=True); t = smooth(160, 262, xx)[..., None]; f = lo_ * (1 - t) + hi_ * t
    src = un[:, 250:290]; gr = src - cv2.GaussianBlur(src, (0, 0), 5); gr = np.tile(np.hstack([gr, gr[:, ::-1]]), (1, 13, 1))[:, :1024]; f = f + gr * .9
    fill = np.clip(cv2.remap(f.astype(np.float32), xx, yy - sl * (xx - 176), cv2.INTER_CUBIC), 0, 1); fill[..., :3] = np.minimum(fill[..., :3], fill[..., 3:])
    hole = cv2.dilate(poly(HAM, 0), np.ones((5, 5))); near = poly([[164, 655], [250, 655], [250, 674.5], [164, 676]], 1.8)   # + contact shadow
    k = np.maximum(hole * (yy > 640), near)[..., None]
    clean = M * (1 - k) + fill * k; clean *= ((xx < 430) & (yy > 640)).astype(np.float32)[..., None]
    cut = np.where((xx > 166) & (xx < 250), smooth(-1.4, .6, yy - BACK(xx)), 1)[..., None]; clean *= cut; clean *= np.where(((xx <= 166) | (xx >= 250)) & (yy < 655), 0, 1)[..., None]
    # rest plate: real contact shadow kept, pixels under the hammer edge extended from the shadow below it
    hm = (cv2.dilate((ham > .003).astype(np.uint8), np.ones((3, 3))) > 0) & (yy < 676) & (yy > 655)
    rest = A.copy()
    for x in range(168, 248):
        j = np.nonzero(hm[:, x])[0]
        if len(j): rest[j, x] = A[j.max() + 1, x] * (1 if A[j.max() + 1, x, 3] > .5 else 0)
    rb = cv2.blur(rest, (13, 1)); z = (hm * (xx >= 172) * (xx < 244))[..., None]; rest = rest * (1 - z) + rb * z       # no per-column streaks in the hidden strip
    rest[..., 3] = np.maximum(rest[..., 3], ((yy > BACK(xx)) & (xx > 168) & (xx < 246) & (yy < 690))); rest *= cut
    # --- bolt: dark recess from iron cloned beside it
    bm = poly(BOLT, 0); bm = cv2.dilate(bm, cv2.getStructuringElement(2, (7, 7))); soft = cv2.GaussianBlur(bm, (0, 0), 1.2)
    iron = np.clip(cv2.remap(M, xx - 46, yy + 4, cv2.INTER_CUBIC), 0, 1)
    lum = (iron[..., :3] @ LUM)[..., None]; rec = lum * np.array([1., .62, .34]) * .75 + np.array([.062, .030, .008])
    inner = cv2.GaussianBlur(cv2.erode(bm, np.ones((9, 9))), (0, 0), 1.2)[..., None]
    halo = np.clip(cv2.GaussianBlur(bm, (0, 0), 7) * 1.3, 0, 1)[..., None] * (1 - soft[..., None])
    def unlit(P):
        o = P.copy(); rgb = o[..., :3]; rgb = rgb * (1 - soft[..., None]) + np.minimum(rgb, rec * (.55 + .45 * inner)) * soft[..., None]
        g = (rgb @ LUM)[..., None]; rgb = rgb * (1 - .6 * halo) + np.minimum(rgb, g * np.array([1.10, 1., .86])) * .6 * halo
        o[..., :3] = np.minimum(rgb, o[..., 3:]); return o
    glow = np.clip(M[..., :3] - unlit(M)[..., :3], 0, 1) * np.clip(cv2.GaussianBlur(cv2.dilate(bm, np.ones((5, 5))), (0, 0), 1.5), 0, 1)[..., None]
    def save(n, P): Image.fromarray(straight8(P)).save(R + f'art/working_rig_{n}.png')
    save('char', char); save('anvil_rest', unlit(rest)); save('anvil_clean', unlit(clean))
    g = glow.max(-1, keepdims=True); save('bolt', np.dstack([glow, g]))
    return char


def weights(char):
    """1 on the arm/paw/hammer, 0 on the body; Laplace in between (quarter resolution)."""
    q = 4; n = 256; X = xx[q//2::q, q//2::q]; Y = yy[q//2::q, q//2::q]; a = cv2.resize(char[..., 3], (n, n), interpolation=cv2.INTER_AREA)
    one = ((X < 405) & (Y > 380)) | ((X < 430) & (Y > 570))
    edge = np.interp(Y, [545, 560, 600, 620, 640, 660, 680, 700, 740], [482, 473, 470, 475, 480, 486, 495, 508, 530])      # body side below the armpit
    zero = (X > 545) | (Y < 340) | ((Y > 556) & (X > edge - 9))
    one &= ~zero; fx = one | zero; idx = -np.ones((n, n), int); fr = ~fx; idx[fr] = np.arange(fr.sum()); r, c, v = [], [], []; b = np.zeros(fr.sum())
    I, J = np.nonzero(fr)
    for di, dj in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        i, j = np.clip(I + di, 0, n - 1), np.clip(J + dj, 0, n - 1); k = idx[i, j]; me = idx[I, J]; s = k >= 0
        r += [me[s], me]; c += [k[s], me]; v += [-np.ones(s.sum()), np.ones(len(me))]; np.add.at(b, me[~s], one[i, j][~s].astype(float))
    w = one.astype(float); w[fr] = spsolve(coo_matrix((np.concatenate(v), (np.concatenate(r), np.concatenate(c)))).tocsr(), b)
    w = cv2.resize(w.astype(np.float32), (1024, 1024), interpolation=cv2.INTER_CUBIC); w = cv2.GaussianBlur(np.clip(w, 0, 1), (0, 0), 3)
    return w * w * (3 - 2 * w) * .5 + w * .5


class Rig:
    BOX = (60, 290, 580, 740)                   # area the arm may sweep (x0,y0,x1,y1)
    def __init__(s, pivot=PIV):
        s.char = load_rgba(R + 'art/working_rig_char.png'); s.rest = load_rgba(R + 'art/working_rig_anvil_rest.png'); s.clean = load_rgba(R + 'art/working_rig_anvil_clean.png')
        s.glow = load_rgba(R + 'art/working_rig_bolt.png')[..., :3]; s.W = weights(s.char); s.piv = pivot; s._c = {}

    def fwd(s, x, y, w, deg):
        th = np.radians(deg) * w; dx, dy = x - s.piv[0], y - s.piv[1]
        return s.piv[0] + dx * np.cos(th) - dy * np.sin(th), s.piv[1] + dx * np.sin(th) + dy * np.cos(th)

    def maps(s, deg):
        k = round(float(deg), 2)
        if k not in s._c:
            st = 5; gx, gy = np.meshgrid(np.arange(0, 620, st), np.arange(200, 800, st)); ok = np.ones(gx.shape, bool)
            w = s.W[gy, gx]; fx, fy = s.fwd(gx, gy, w, k)
            x0, y0, x1, y1 = s.BOX; Y, X = np.mgrid[y0:y1, x0:x1].astype(np.float64)
            # coarse guess from scattered displaced grid, then polish by fixed-point iterations on the exact map
            I = LinearNDInterpolator(np.c_[fx.ravel(), fy.ravel()], np.c_[gx.ravel(), gy.ravel()].astype(float)); S = I(X[::2, ::2], Y[::2, ::2])
            sx, sy = (cv2.resize(np.nan_to_num(S[..., i], nan=-50).astype(np.float32), (x1 - x0, y1 - y0), interpolation=cv2.INTER_LINEAR).astype(np.float64) for i in (0, 1))
            for _ in range(4):
                ww = cv2.remap(s.W, sx.astype(np.float32), sy.astype(np.float32), cv2.INTER_LINEAR).astype(np.float64); px, py = s.fwd(sx, sy, ww, k)
                th = np.radians(k) * ww; ex, ey = X - px, Y - py; sx += (ex * np.cos(th) + ey * np.sin(th)) * .8; sy += (-ex * np.sin(th) + ey * np.cos(th)) * .8
            s._c[k] = (sx.astype(np.float32), sy.astype(np.float32))
        return s._c[k]

    def arm(s, char, deg):
        """Character layer with the arm turned by deg (clockwise = lift)."""
        if abs(deg) < .01: return char
        x0, y0, x1, y1 = s.BOX; mx, my = s.maps(deg); o = char.copy(); w = cv2.remap(char, mx, my, cv2.INTER_CUBIC, borderValue=0)
        w = np.clip(w, 0, 1); w[..., :3] = np.minimum(w[..., :3], w[..., 3:]); o[y0:y1, x0:x1] = w
        return o

    def anvil(s, deg):
        k = float(smooth(0, 3.0, abs(deg))); return s.rest * (1 - k) + s.clean * k


if __name__ == '__main__':
    import sys, time
    build(); r = Rig(); Image.fromarray(np.uint8(r.W * 255)).save(R + 'review/s2/rig_weights.png')
    G = r.glow; g = np.dstack([G, G.max(-1)])
    def pose(d): return over(over(r.anvil(d), g * 1.0), r.arm(r.char, d))
    M = load_rgba(R + 'art/working_plate.png'); e = np.abs(pose(0) - M); print('rest error max/mean', e.max() * 255, e.mean() * 255, np.unravel_index(e.max(-1).argmax(), (1024, 1024)))
    ANG = [int(a) for a in sys.argv[1:]] or [0, 8, 15, 22, 28, 32]
    rows = []; zs = []; zc = []
    t = time.time()
    for d in ANG:
        P = pose(d); c = P[290:740, 20:640]; rows.append([np.uint8(np.clip(on_bg(c, b), 0, 1) * 255) for b in (DARK, LIGHT)])
        z = P[330:620, 360:600]; zs.append([cv2.resize(np.uint8(np.clip(on_bg(z, b) ** .7, 0, 1) * 255), None, fx=2, fy=2, interpolation=3) for b in (DARK, LIGHT)])
        z = P[630:720, 110:330]; zc.append([cv2.resize(np.uint8(np.clip(on_bg(z, b), 0, 1) * 255), None, fx=2.5, fy=2.5, interpolation=3) for b in (DARK, LIGHT)])
    print(time.time() - t, 's')
    for i, n in ((0, 'dark'), (1, 'light')): Image.fromarray(np.vstack([np.hstack([x[i] for x in rows[:3]]), np.hstack([x[i] for x in rows[3:]])])).save(R + f'review/s2/rig_poses_{n}.png')
    for i, n in ((0, 'dark'), (1, 'light')): Image.fromarray(np.vstack([np.hstack([x[i] for x in zs[:3]]), np.hstack([x[i] for x in zs[3:]])])).save(R + f'review/s2/rig_root_{n}.png')
    Image.fromarray(np.vstack([np.hstack(zc[k]) for k in (0, 1, len(zc) - 2)])).save(R + 'review/s2/rig_contact_plate.png')
    Image.fromarray(np.vstack([np.hstack([np.uint8(np.clip(on_bg(x, b), 0, 1) * 255)[670:940, 30:430] for b in (DARK, LIGHT)]) for x in (r.clean, over(r.clean, g))])).save(R + 'review/s2/rig_anvil_plate.png')
