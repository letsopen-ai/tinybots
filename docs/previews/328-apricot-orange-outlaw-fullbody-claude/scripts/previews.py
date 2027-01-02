"""All preview images, made from the decoded files in <deliver>/pack. usage: previews.py [stills|sheets|gifs ...]"""
import sys
from concurrent.futures import ThreadPoolExecutor
from PIL import ImageDraw, ImageFont
from animlib import *
OUT = R + 'deliver/328-apricot-orange-outlaw-fullbody-claude/'; PACK, V = OUT + 'pack/', OUT + 'previews/'
ANIM = [s + x for s in STATES for x in ('', '-v2')]; font = lambda z: ImageFont.truetype('/System/Library/Fonts/Helvetica.ttc', z)
from landmarks import MOUTH, CHAIN, SHUT
_c = {}


def load(stem):
    if stem not in _c: fr, du, _ = decode(PACK + stem + '.webp'); _c[stem] = (fr, [d or 0 for d in du])
    return _c[stem]


def at(stem, t): fr, du = load(stem); return fr[at_ms(du, 40 * t)]
def poster(s): return load(s + '-static')[0][0]


def small(f, k):
    """premultiplied resample, as a browser does"""
    P = f.astype(np.float32) / 255; P[..., :3] *= P[..., 3:]; return down512(P, k)


def text(im, s, xy, z=18, fill=None):
    p = Image.fromarray(im); d = ImageDraw.Draw(p); d.text(xy, s, font=font(z), fill=fill or ((255, 196, 110) if im[2, 2].mean() < 128 else (120, 60, 0))); return np.asarray(p).copy()


def cell(f, bg, label, box=None, k=1., z=18, lift=0.):
    """composite on bg -> optional shadow lift -> crop -> resize -> label strip on top"""
    c = comp8(f, bg); c = np.uint8(np.clip(c / 255. * lift, 0, 1)**.8 * 255) if lift else c
    if box: x0, y0, x1, y1 = box; c = c[y0:y1, x0:x1]
    if k != 1: c = cv2.resize(c, None, fx=k, fy=k, interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_CUBIC)
    h = z + 12; t = np.full((h, c.shape[1], 3), bg, np.uint8); return np.vstack([text(t, label, (8, 5), z), c])


def grid(cells, n): return np.vstack([np.hstack((cells[i:i + n] + [np.zeros_like(cells[0]) + cells[0][2, 2]] * n)[:n]) for i in range(0, len(cells), n)])


def save(im, name, colors=0):
    p = Image.fromarray(im); p = p.quantize(colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE) if colors else p; p.save(V + name, optimize=True); print(name, im.shape[:2], os.path.getsize(V + name) // 1024, 'KB')


def stills():
    for bg, nm in ((DARK, 'dark'), (LIGHT, 'light')): save(np.hstack([cell(poster(s), bg, s, k=.86, z=22) for s in STATES]), f'posters_on_{nm}.png')
    b = lambda bg: np.dstack([np.asarray(Image.open(R + f'refs/apricot-orange-bust-on-{bg}-1024.png').convert('RGB').resize((512, 512), Image.LANCZOS)), np.full((512, 512), 255, np.uint8)]); head = (112, 20, 432, 340)
    hd = lambda bg, l: cv2.resize(cell(poster('idle'), bg, l, head, 1.6), (512, 542), interpolation=cv2.INTER_AREA)
    save(np.vstack([np.hstack([cell(b(n), bg, 'APPROVED bust'), cell(poster('idle'), bg, 'NEW full-body idle'), hd(bg, 'NEW idle, head enlarged 1.6x')]) for bg, n in ((DARK, 'dark'), (LIGHT, 'light'))]), 'approved_bust_vs_fullbody.png')
    rows = []
    for k in (96, 64):
        for bg, l in ((DARK, 'dark'), (LIGHT, 'light')):
            one = np.hstack([comp8(small(poster(s), k), bg) for s in STATES]); W = 5 * 96 * 3 + 20; row = np.full((k * 2 + 34, W, 3), bg, np.uint8)
            row[30:30 + k, 0:5 * k] = one; row[30:30 + 2 * k, 500:500 + 10 * k] = cv2.resize(one, None, fx=2, fy=2, interpolation=0); rows.append(text(row, f'{k} px, {l}: true size (left), 2x nearest (right)', (8, 5), 16))
    save(np.vstack(rows), 'small_size_check_96_64.png')
    c = 'closeups/'
    def ch(s): x0, y0, x1, y1 = CHAIN[s]; x, y = (x0 + x1) // 2, (y0 + y1) // 2; return x - 55, y - 55, x + 55, y + 55
    save(grid([cell(poster(s), bg, s, ch(s), 3) for bg in (DARK, LIGHT) for s in STATES] + [cell(poster(s), DARK, s + ', lifted', ch(s), 3, lift=3.) for s in STATES], 5), c + 'cap_chain_all_states.png')
    def fa(s): x0, y0, x1, y1 = MOUTH[s]; x = (x0 + x1) // 2; return x - 100, y1 - 125, x + 100, y1 + 10
    shut = dict(idle=('idle', SHUT['idle']), working=('working-v2', SHUT['working-v2']), searching=('searching', SHUT['searching']), waiting=('waiting', SHUT['waiting']), done=('done-v2', SHUT['done-v2']))
    save(grid([cell(poster(s), DARK, s + ', poster', fa(s), 2) for s in STATES] + [cell(at(*shut[s]), DARK, f'{shut[s][0]}, {shut[s][1] * .04:.2f} s', fa(s), 2) for s in STATES] + [cell(at(*shut[s]), LIGHT, f'{shut[s][0]}, {shut[s][1] * .04:.2f} s', fa(s), 2) for s in STATES], 5), c + 'faces_open_and_shut_all_states.png')
    eye = fa('done'); save(grid([cell(at(n, t), bg, l, eye, 3) for bg in (DARK, LIGHT) for n, t, l in (('done', 0, 'done, rest'), ('done', 50, 'done A 2.00 s, wink'), ('done-v2', 69, 'done B 2.76 s, slow blink'))], 3), c + 'done_face_bust_smirk.png')
    save(grid([cell(poster(s), bg, s + l, None, .8, lift=z) for bg, l, z in ((DARK, ', shadows lifted', 3.), (LIGHT, ', on light', 0.)) for s in STATES], 5), c + 'all_states_lifted_no_tail.png')
    save(grid([cell(poster(s), LIGHT, s + ', feet and edge on light', (b0, 380, b0 + 200, 490), 2, 15) for s, b0 in zip(STATES, (160, 260, 170, 170, 160))], 5), c + 'edges_on_light.png')
    an = (0, 235, 250, 495); save(grid([cell(at(n, t), bg, l, an, 2) for bg in (DARK, LIGHT) for n, t, l in (('working', 48, 'A 1.92 s, downswing'), ('working', 50, 'A 2.00 s, CONTACT'), ('working', 52, 'A 2.08 s, sparks'), ('working-v2', 55, 'B 2.20 s, second tap'))], 4), c + 'working_strike_contact_sparks.png')
    save(grid([cell(at('working', 90 + i), DARK, f'rest, {3.6 + .04 * i:.2f} s', (30, 330, 190, 490), 2, 15) for i in (0, 2, 4, 6, 8, 10)], 6), c + 'working_rest_live_bolt.png')
    la = (45, 195, 145, 415); save(grid([cell(at(n, t), bg, l, la, 2.6, 14) for bg in (DARK, LIGHT) for n, t, l in (('searching', 0, 'A 0.00 s, rest'), ('searching', 24, 'A 0.96 s'), ('searching', 50, 'A 2.00 s, peak'), ('searching-v2', 34, 'B 1.36 s, flare'), ('searching-v2', 58, 'B 2.32 s, flare'), ('searching-v2', 70, 'B 2.80 s, ember'))], 6), c + 'searching_flame.png')
    sa = (45, 105, 170, 325); save(grid([cell(at(n, t), bg, l, sa, 2.4, 14) for bg in (DARK, LIGHT) for n, t, l in [('waiting', t, f'A {t * .04:.2f} s') for t in (0, 1, 2)] + [('waiting-v2', t, f'B {t * .04:.2f} s') for t in (30, 31, 99)]], 6), c + 'waiting_sand.png')
    fi = (30, 60, 220, 250); save(grid([cell(at(n, t), bg, l, fi, 2, 15) for bg in (DARK, LIGHT) for n, t, l in (('done', 0, 'rest 0.00 s'), ('done', 20, 'A 0.80 s'), ('done', 22, 'A 0.88 s'), ('done', 51, 'A 2.04 s, surge'), ('done-v2', 37, 'B 1.48 s, beat 1'), ('done-v2', 51, 'B 2.04 s, beat 2'))], 6), c + 'done_electricity.png')


KEY = {'idle': [0, 20, 40, 54, 55, 56, 57, 58, 59, 70, 90, 109], 'idle-v2': [0, 30, 58, 59, 60, 61, 63, 66, 67, 68, 69, 100],
       'working': [0, 20, 38, 41, 45, 48, 49, 50, 51, 52, 54, 57, 59, 63, 90, 129], 'working-v2': [0, 20, 40, 43, 45, 46, 47, 49, 52, 54, 55, 57, 59, 63, 97, 134],
       'searching': [0, 12, 24, 36, 44, 50, 56, 66, 78, 88, 89, 90, 91, 104, 120, 134], 'searching-v2': [0, 16, 28, 34, 38, 46, 54, 58, 62, 70, 80, 93, 97, 101, 120, 139],
       'waiting': [0, 10, 20, 30, 45, 60, 66, 67, 68, 69, 80, 95, 110, 120, 130, 136], 'waiting-v2': [0, 10, 25, 40, 58, 59, 60, 62, 67, 69, 80, 92, 97, 103, 125, 141],
       'done': [0, 15, 30, 44, 46, 47, 48, 50, 51, 52, 54, 56, 58, 70, 100, 129], 'done-v2': [0, 15, 30, 36, 37, 40, 48, 50, 51, 53, 62, 64, 69, 74, 100, 134]}


def sheets():
    for n in ANIM:
        for bg, nm in ((DARK, 'dark'), (LIGHT, 'light')):
            if nm == 'light' and n.startswith('idle'): continue
            save(grid([cell(at(n, t), bg, f'{n}  {t * .04:.2f} s', None, .5, 14) for t in KEY[n]], 4 if len(KEY[n]) == 16 else 6), f'sheets/{n}_decoded_{nm}.png', 256)
    P = {'working': [(0, 'rest'), (39, 'lift'), (45, 'top'), (48, 'downswing'), (50, 'CONTACT'), (52, 'sparks'), (54, 'recoil'), (63, 'settled')], 'working-v2': [(0, 'rest'), (43, 'lift 1'), (46, 'TAP 1'), (52, 'lift 2'), (54, 'downswing'), (55, 'TAP 2'), (58, 'bounce'), (63, 'settled')]}
    for bg, nm in ((DARK, ''), (LIGHT, '_light')): save(grid([cell(at(n, t), bg, f'{"AB"[n != "working"]} {t * .04:.2f} s {l}', None, .55, 15) for n in P for t, l in P[n]], 8), f'working_strike_phases{nm}.png', 256)


def gif(n):
    fr, du = load(n); d = tempfile.mkdtemp(); i = 0
    for f, t in zip(fr, du):                                # one image per 40 ms tick = 25 fps, the grid of the pack
        c = Image.fromarray(comp8(small(f, 320), DARK))
        for _ in range(t // 40): c.save(f'{d}/{i:04d}.png', compress_level=1); i += 1
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-framerate', '25', '-i', d + '/%04d.png', '-filter_complex', '[0]split[a][b];[a]palettegen=max_colors=192:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', V + f'gifs/{n}.gif'], check=True)
    shutil.rmtree(d); return n, i, os.path.getsize(V + f'gifs/{n}.gif') // 1024


def gifs():
    with ThreadPoolExecutor(5) as ex:
        for r in ex.map(gif, ANIM): print('gif', *r, 'KB')


if __name__ == '__main__':
    for w in sys.argv[1:] or ('stills', 'sheets', 'gifs'): globals()[w]()
