"""Final verification of the 15 shipped files. Decodes pack/*.webp with Pillow; the renderer's source ticks (loops/*.npy) are used only as reference.
usage: verify_final.py   -> <deliver>/VERIFY.json + VERIFY.txt. Exit code 1 if any pass/fail check fails.
"dark" = premultiplied composite on the app background #1d2228, 8-bit levels; MAE = mean absolute error over pixels and channels."""
import hashlib, struct, sys
from multiprocessing import Pool
from animlib import *
from landmarks import MOUTH, CHAIN
OUT = R + 'deliver/328-apricot-orange-outlaw-fullbody-claude/'; PACK = (OUT + 'pack/') if os.path.exists(OUT + 'pack/idle.webp') else R + 'pack/'
MS = dict(idle=4400, idle_v2=5200, working=5200, working_v2=5400, searching=5400, searching_v2=5600, waiting=5480, waiting_v2=5680, done=5200, done_v2=5400)
# effect boxes in the 512 px output (x0,y0,x1,y1): glowing emblem / lantern glass / falling sand thread / charged fist
FXBOX = dict(working=(98, 380, 142, 440), searching=(75, 280, 135, 365), waiting=(104, 222, 116, 280), done=(45, 75, 165, 215))
# regions that are ALLOWED to change besides the eyes (light of the prop also reaches the fur around it; waiting: glint on the brass)
ALLOW = dict(idle=[], searching=[(40, 150, 300, 425)], waiting=[(45, 105, 175, 325)], done=[(0, 40, 235, 330)], working=[(0, 190, 290, 495)])
sl = lambda b: (slice(b[1], b[3]), slice(b[0], b[2]))


def box512(s, b):
    (a, c), (d, e) = final_xy(s, b[0] / 2, b[1] / 2), final_xy(s, b[2] / 2, b[3] / 2); return slice(int(c), int(np.ceil(e))), slice(int(a), int(np.ceil(d)))


def regions(s):
    g = json.load(open(R + f'geom/{s}.json'))['eyes']; L, Rr = [g[k] for k in ('viewer_left', 'viewer_right')]
    eyes = np.zeros((512, 512), bool)
    for e in (L, Rr): b = e['box']; eyes[box512(s, (b[0] - 10, b[1] - 10, b[2] + 10, b[3] + 10))] = 1
    # the bust's own smirk: the dark line in the clean art plus 4 px of fur around it (the whole box would also contain the lower rims of the eyes, which blink)
    b = sl(MOUTH[s]); dark = (comp8(down512(load_rgba(R + f'art/{s}_plate.png'), box=FINAL_BOX[s]), DARK)[b] @ LUM < 60).astype(np.uint8); _, lab, st, ce = cv2.connectedComponentsWithStats(dark, connectivity=8)
    face = np.zeros((512, 512), bool); face[b] = cv2.dilate(np.uint8(lab == 1 + st[1:, 4].argmax()), np.ones((9, 9))) > 0
    al = eyes.copy()
    for x0, y0, x1, y1 in ALLOW[s]: al[y0:y1, x0:x1] = 1
    return eyes, face, al


def parts(s, D):
    """Smirk and cap chain against the clean art (plate). dark: pixels darker than luminance 45 in the smirk box = size of the mouth line; an open mouth or a grin would change it."""
    new = comp8(down512(load_rgba(R + f'art/{s}_plate.png'), box=FINAL_BOX[s]), DARK).astype(np.float32); m, c = sl(MOUTH[s]), sl(CHAIN[s]); dk = lambda f: int(((f[m] @ LUM) < 45).sum())
    return dict(dark=[dk(f) for f in D], dark_plate=dk(new), mouth=float(np.abs(D[0][m] - new[m]).mean()), chain=float(np.abs(D[0][c] - new[c]).mean()))


def container(b):
    i, an, loop, kinds = 12, [], None, set()
    while i < len(b):
        k, z = b[i:i + 4], struct.unpack('<I', b[i + 4:i + 8])[0]; kinds.add(k.decode().strip())
        if k == b'ANIM': loop = struct.unpack('<H', b[i + 12:i + 14])[0]
        if k == b'ANMF': an.append(int.from_bytes(b[i + 20:i + 23], 'little'))
        i += 8 + z + (z & 1)
    return loop, an, kinds


def one(stem):
    cv2.setNumThreads(1); n = stem.replace('-', '_'); s = n.split('_')[0]; static = n.endswith('static'); p = PACK + stem + '.webp'; b = open(p, 'rb').read()
    loop, an, kinds = container(b); im = Image.open(p); nf = getattr(im, 'n_frames', 1); mode, size = im.mode, im.size; fr, _, _ = decode(p)
    r = dict(file=stem + '.webp', bytes=len(b), sha256=hashlib.sha256(b).hexdigest(), size=list(size), mode=mode, frames=nf); C = r['checks'] = {}; m = r['measured'] = {}
    C['512x512 RGBA'] = size == (512, 512) and mode == 'RGBA' and all(f.shape == (512, 512, 4) for f in fr)
    C['all four corners alpha 0'] = all(f[y, x, 3] == 0 for f in fr for y in (0, -1) for x in (0, -1))
    m['max_border_alpha'] = int(max(max(f[0, :, 3].max(), f[-1, :, 3].max(), f[:, 0, 3].max(), f[:, -1, 3].max()) for f in fr)); C['outermost pixel ring alpha <= 4'] = m['max_border_alpha'] <= 4
    u = np.max([f[..., 3] for f in fr], 0); y, x = np.nonzero(u > 8); m['visible_extent_xyxy'] = [int(v) for v in (x.min(), y.min(), x.max(), y.max())]
    op = [int((f[..., 3] >= 250).sum()) for f in fr]; m['opaque_pixels_min_max'] = [min(op), max(op)]
    q = parts(s, np.stack([comp8(f, DARK) for f in fr]).astype(np.float32)); m['smirk_dark_pixels_plate_frame0_min_max'] = [q['dark_plate'], q['dark'][0], min(q['dark']), max(q['dark'])]
    m['smirk_box_MAE_to_plate_frame0'], m['chain_box_MAE_to_plate_frame0'] = round(q['mouth'], 2), round(q['chain'], 2)
    C['smirk of frame 0 = clean art within codec noise (MAE < 5)'] = q['mouth'] < 5; C['cap chain area of frame 0 = clean art within codec noise (MAE < 5)'] = q['chain'] < 5
    C['smirk keeps its size in every frame (dark pixels within 15% of the clean art)'] = max(abs(v - q['dark_plate']) for v in q['dark']) <= .15 * q['dark_plate']
    if static: C['single frame'] = nf == 1 and not an; r['duration_ms'] = None; return r
    poster = decode(PACK + s + '-static.webp')[0][0]; D = np.stack([comp8(f, DARK) for f in fr]).astype(np.int16); P = comp8(poster, DARK).astype(np.int16)
    r['duration_ms'] = sum(an); m['frame_durations_ms'] = sorted(set(an)); m['loop_field'] = loop
    C['loop = 0 (endless)'] = loop == 0; C['duration as designed'] = sum(an) == MS[n]; C['durations on the 40 ms grid'] = all(d % 40 == 0 and d > 0 for d in an); C['decoded frames = ANMF chunks'] = nf == len(an) == len(fr)
    C['alpha complete: opaque area never below 97% of frame 0'] = min(op) >= .97 * op[0]
    eyes, face, al = regions(s); ix = lambda t: at_ms(an, 40 * t); mae = lambda a, c, k=...: float(np.abs(a[k] - c[k]).mean())
    m['poster_vs_frame0_MAE'] = round(mae(D[0], P), 2); C['poster = frame 0 within codec noise (MAE < 2.5)'] = m['poster_vs_frame0_MAE'] < 2.5
    m['last_vs_first_frame_MAE'] = round(mae(D[-1], D[0]), 2); m['seam_step_over_median_step'] = None
    step = [mae(D[i], D[i - 1]) for i in range(len(D))]; m['seam_step_over_median_step'] = [round(step[0], 2), round(float(np.median(step)), 2)]
    if s == 'idle': from loop_idle import rest; src = rest[None]
    else: src = np.load(R + f'loops/{n}.npy', mmap_mode='r')
    S0 = comp8(np.array(src[0]), DARK).astype(np.int16)              # codec floor: what WebP does to frame 0 itself
    # drift outside the hand-drawn moving regions
    from_s = MS and CALM(n); k = [i for i in range(len(D)) if from_s is None or i in from_s]; out = ~al & (np.maximum(fr[0][..., 3], 0) > 0)
    e = [mae(D[i], D[0], out) for i in k]; m['drift_frames_tested'] = len(k); m['MAE_to_frame0_whole_max'] = round(max(mae(D[i], D[0]) for i in range(len(D))), 2); m['MAE_to_frame0_outside_moving_regions_max'] = round(max(e), 2)
    fl = mae(D[0], S0, out); m['codec_error_of_frame0_outside'] = round(fl, 2); C['outside moving regions: MAE to frame 0 < 2x codec error of frame 0'] = max(e) < 2 * fl
    sh = []                                                # whole-pixel/sub-pixel displacement of cap (top 150 rows) and of the lower body
    for a, c in ((20, 148), (350, 478)):
        x0, x1 = (270, 462) if s == 'working' else (230, 422); w = cv2.createHanningWindow((x1 - x0, c - a), cv2.CV_32F); g = lambda q: (q[a:c, x0:x1] @ LUM).astype(np.float32)
        sh.append(max(float(np.hypot(*cv2.phaseCorrelate(g(D[0]), g(D[i]), w)[0])) for i in k))
    m['cap_and_feet_shift_px_max'] = [round(v, 3) for v in sh]; C['cap and feet do not move (< 0.15 px)'] = max(sh) < .15
    # no tail: nothing opaque may ever appear outside the poster silhouette, except in the prop/effect regions
    sil = cv2.dilate((fr[0][..., 3] > 24).astype(np.uint8), np.ones((7, 7))) > 0; z = [int(((fr[i][..., 3] > 24) & ~sil & ~al).sum()) for i in range(len(fr))]; m['new_silhouette_pixels_max'] = max(z) if s != 'working' else max(z[i] for i in k)
    C['no new shape outside the poster silhouette'] = m['new_silhouette_pixels_max'] == 0
    # the smirk and the cap chain: every frame equals frame 0 while the body rests
    ch0 = np.zeros((512, 512), bool); ch0[sl(CHAIN[s])] = 1; ch0 &= ~eyes; cf = mae(D[0], S0, ch0); m['chain_box_MAE_to_frame0_max'], m['codec_error_of_frame0_chain'] = round(max(mae(D[i], D[0], ch0) for i in k), 2), round(cf, 2); C['cap chain does not swing, nothing hangs from it: MAE to frame 0 < 2x codec error of frame 0'] = max(mae(D[i], D[0], ch0) for i in k) < 2 * cf
    f = [mae(D[i], D[0], face) for i in k]; bl = lambda a: cv2.blur(a.astype(np.float32), (5, 5))[face]; fm = [float(np.abs(bl(D[i]) - bl(D[0])).max()) for i in k]; yy, xx = np.nonzero(face)
    m['smirk_box_xyxy'] = [int(xx.min()), int(yy.min()), int(xx.max()) + 1, int(yy.max()) + 1]; m['smirk_MAE_to_frame0_max'] = round(max(f), 2); m['smirk_5x5_mean_change_max'] = round(max(fm), 1)
    ff = mae(D[0], S0, face); m['codec_error_of_frame0_smirk'] = round(ff, 2); C['smirk: MAE to frame 0 < 2x codec error of frame 0'] = max(f) < 2 * ff
    if s != 'idle':
        S = np.stack([comp8(np.array(src[t]), DARK)[face] for t in range(len(src))]).astype(int)
        q = [t for t in range(len(src)) if from_s is None or ix(t) in from_s]; m['smirk_renderer_maxdiff'] = int(max(np.abs(S[t] - S[0]).max() for t in q))
        C['smirk: renderer output identical in all tested frames (<= 1 level)'] = m['smirk_renderer_maxdiff'] <= 1
        fx = sl(FXBOX[s]); ch = [np.abs(D[i][fx] - D[i - 1][fx]).max(-1) for i in range(len(D))]; m['effect_box_xyxy'] = [fx[1].start, fx[0].start, fx[1].stop, fx[0].stop]
        T = np.cumsum([0] + an[:-1]) // 40; sc = [float(np.abs(comp8(np.array(src[T[i]]), DARK)[fx].astype(int) - comp8(np.array(src[T[i - 1]]), DARK)[fx]).max()) for i in range(len(T))]
        m['effect_step_MAE_min_median_max'] = [round(float(g([c.mean() for c in ch])), 2) for g in (np.min, np.median, np.max)]; m['effect_pixels_changed_over_10_min'] = int(min((c > 10).sum() for c in ch)); m['effect_renderer_maxchange_min'] = int(min(sc))
        m['longest_time_without_effect_change_ms'] = max(an); C['effect changes on every stored frame (>= 5 px by > 10 levels)'] = m['effect_pixels_changed_over_10_min'] >= 5; C['effect never held longer than 80 ms'] = max(an) <= 80
    return r


def CALM(n):
    """working only: stored frames in which the body is at rest (no swing, lean, sink or squint). None = all frames."""
    if not n.startswith('working'): return None
    c = json.load(open(R + 'loops/working_cfg.json'))[n]; an = container(open(PACK + n.replace('_', '-') + '.webp', 'rb').read())[1]; T = np.cumsum([0] + an[:-1]) // 40
    return {i for i, t in enumerate(T) if t < c['first'] - 1 or t > c['last_move']}


if __name__ == '__main__':
    from loop_working import CFG
    json.dump({n: dict(first=min([*c['ang'], *c['lean']]), last_move=max([*c['ang'], *c['lean'], *c['sink']])) for n, c in CFG.items()}, open(R + 'loops/working_cfg.json', 'w'))
    stems = [s + x for s in STATES for x in ('', '-v2', '-static')]
    with Pool(6) as p: res = p.map(one, stems, chunksize=1)
    bad = [(r['file'], k) for r in res for k, v in r['checks'].items() if not v]; A = sum(r['bytes'] for r in res if r['duration_ms']); tot = sum(r['bytes'] for r in res)
    doc = dict(pack_dir='pack/', files=res, totals=dict(files=len(res), animated_bytes=A, poster_bytes=tot - A, total_bytes=tot), checks_run=sum(len(r['checks']) for r in res), failed=bad,
               notes=['working: drift, silhouette, smirk and chain position checks use only the frames where the body is at rest; during the strike the body moves on purpose.',
                      'Drift, smirk and chain limits are 2x the codec error measured on frame 0 of the same file.',
                      'The smirk size check covers every frame, also during the strike.',
                      'That no state has a tail, claws, a second mouth or a loose charm in the posters was judged by eye (previews/closeups); the numbers show that no frame adds anything to the poster.', 'Not tested: real-time playback in a browser.'])
    json.dump(doc, open(OUT + 'VERIFY.json', 'w'), indent=1, default=lambda v: v.item())
    L = [f"Apricot Orange Outlaw pack, final verification: {doc['checks_run']} checks, {len(bad)} failed", '', f"{'file':24}{'bytes':>9}{'ms':>7}{'frames':>8}  sha256"]
    L += [f"{r['file']:24}{r['bytes']:>9}{r['duration_ms'] or '-':>7}{r['frames']:>8}  {r['sha256']}" for r in res] + [f"{'total':24}{tot:>9}   animated {A}, posters {tot - A}", '']
    for r in res: L += [r['file']] + [f"  {'PASS' if v else 'FAIL'}  {k}" for k, v in r['checks'].items()] + [f'        {k}: {v}' for k, v in r['measured'].items()] + ['']
    open(OUT + 'VERIFY.txt', 'w').write('\n'.join(L + ['Notes'] + ['- ' + t for t in doc['notes']]) + '\n'); print('\n'.join(L[:20])); print('FAILED', bad); sys.exit(bool(bad))
