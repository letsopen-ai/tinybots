"""art/<state>_master.png -> art/<state>_plate.png. Local clean-up of the matte only: nothing generated, masters stay as they are.
1 props: slate backdrop pixels still joined to the outside (gaps beside the lantern glass, outline of the iron, paw on the hourglass) become transparent.
2 props: edge alpha is un-mixed between slate and the solid surface beside it, so the source's own antialiasing is used instead of a hard black step.
3 fur tips: slate residue in half-transparent strands is lifted to the neighbouring strand colour."""
import sys
from scipy import ndimage as ndi
from animlib import *
BOX = dict(idle=[], working=[(20, 640, 440, 940), (150, 510, 262, 672), (236, 540, 412, 616)], searching=[(100, 425, 306, 812)], waiting=[(110, 222, 352, 650)], done=[(276, 362, 300, 384)])
INNER = dict(waiting=[[(204, 272), (276, 272), (296, 300), (298, 330), (286, 365), (262, 396), (246, 420), (246, 436), (274, 468), (298, 510), (300, 545), (290, 585), (190, 585), (178, 545), (200, 480), (232, 436), (232, 420), (214, 396), (190, 365), (176, 330), (178, 300)]],
             searching=[[(178, 592), (248, 592), (262, 625), (264, 655), (248, 696), (178, 696), (162, 655), (164, 625)], [(184, 502), (246, 502), (246, 582), (184, 582)]], working=[])
# gaps in which only backdrop can show (beside the lantern glass; outside the upper bulb of the hourglass)
GAP = dict(searching=[[(168, 562), (181, 562), (178, 590), (165, 608), (158.5, 636), (157, 656), (162, 678), (171, 699), (172, 710), (160, 712), (150, 700), (146, 680), (155, 630)], [(248, 562), (264, 562), (273, 630), (276, 688), (264, 712), (248, 708), (254, 692), (266, 668), (269, 640), (265, 615), (256, 594), (249, 588)], [(256, 484), (296, 484), (304, 516), (278, 516), (270, 500)]],
           waiting=[[(174, 279), (190, 279), (183, 285), (174, 296), (168.5, 311), (169, 330), (172, 352), (166, 352), (168, 300)], [(284, 277), (300, 277), (306, 290), (306, 352), (300, 352), (302.5, 335), (304, 318), (303, 305), (299, 294), (292, 284)], [(338, 585), (380, 585), (380, 665), (338, 665)], [(112, 425), (153, 425), (153, 444), (172, 444), (172, 425), (205, 425), (212, 462), (196, 470), (112, 470)], [(252, 438), (262, 430), (300, 455), (306, 505), (300, 505), (276, 466)], [(320, 455), (345, 455), (345, 500), (320, 500)], [(110, 560), (160, 560), (160, 600), (110, 600)]])
DEP = dict(searching=1.1, waiting=1.1)          # brass has its own dark contour lines: un-mix only the outermost pixel there
yy, xx = np.mgrid[0:1024, 0:1024]
for s in sys.argv[1:] or STATES:
    M = np.asarray(Image.open(R + f'art/{s}_master.png')).astype(np.float32) / 255; C, a = M[..., :3].copy(), M[..., 3].copy(); lum = C @ LUM
    B = np.array(json.load(open(R + f'logs/matte_{s}.json'))['backdrop'], np.float32) / 255; bl = float(B @ LUM)
    warm = (C[..., 0] - C[..., 2]) / np.maximum(C[..., 0], .08); P = np.zeros(a.shape, bool); inn = np.zeros(a.shape, np.uint8)
    for x0, y0, x1, y1 in BOX[s]: P[y0:y1, x0:x1] = 1
    for q in INNER.get(s, []): cv2.fillPoly(inn, [np.int32(q)], 1)
    P &= inn == 0
    # 1 flood
    slate = P & ((s != 'working') | (yy < 700)) & (lum < bl + .045) & (C[..., 0] - C[..., 2] < .012); out0 = a <= .02; lab, n = ndi.label(slate | out0, np.ones((3, 3))); ok = np.unique(lab[out0]); fl = slate & np.isin(lab, ok[ok > 0])
    if s == 'searching': lb, n = ndi.label(slate); z = np.r_[0, ndi.sum(slate, lb, range(1, n + 1))]; fl |= slate & (z >= 10)[lb]
    gp = np.zeros(a.shape, np.uint8)
    for q in GAP.get(s, []): cv2.fillPoly(gp, [np.int32(np.round(q))], 1)
    cold = C[..., 0] - C[..., 2]; fl |= (gp > 0) & (lum < bl + .13) & (cold < .085); fl |= (gp > 0) & (a < .9) & (cold < .05) & (s == 'waiting'); a[fl] = 0
    if s == 'searching':      # contact line between glass and brass: near-black on light backgrounds, lifted to dark bronze
        ct = (cv2.dilate(gp, np.ones((7, 7))) > 0) & (a > .5) & (yy > 596) & (yy < 690) & (np.abs(xx - 213) > 44); k = np.clip((.30 - lum) / .15, 0, 1)[..., None] * ct[..., None] * .8; C = C * (1 - k) + np.array([.47, .29, .13], np.float32) * k
    # 2 un-mix
    solid = a > .5; dep = cv2.distanceTransform(np.pad(solid, 1).astype(np.uint8), cv2.DIST_L2, 5)[1:-1, 1:-1]; core = solid & (dep >= 2.2); i = ndi.distance_transform_edt(~core, return_distances=False, return_indices=True)
    N = wblur(C, core.astype(np.float32), 1.)[i[0], i[1]]; near = np.hypot(i[0] - yy, i[1] - xx) < 4.5; D = N - B; dd = (D * D).sum(-1); pr = ((C - B) * D).sum(-1) / np.maximum(dd, 1e-4); conf = smooth(.02, .07, np.sqrt(dd))
    e = P & (dep < DEP.get(s, 2.2)) & (a > 0) & near; al = np.clip((pr - .10) / .70, 0, 1); al = al * conf + np.minimum(a, smooth(.5, 2., dep)) * (1 - conf); w = np.clip((1 - np.clip(pr, 0, 1)) * 1.3, 0, 1)[..., None]
    un = np.clip((C - (1 - al[..., None]) * B) / np.maximum(al[..., None], .25), 0, 1); C = np.where(e[..., None], un * (1 - w) + N * w, C); a = np.where(e, np.minimum(a, al), a)
    if s == 'working':      # dark iron underside: too close to slate for un-mixing, so only the stair steps are smoothed
        low = P & (yy >= 690) & ((M[..., 3] > .02) | (cv2.blur(M[..., 3], (5, 5)) > 0)); sm = smooth(.35, .95, cv2.GaussianBlur((M[..., 3] > .5).astype(np.float32), (0, 0), .9)); ed = low & (cv2.erode((M[..., 3] > .5).astype(np.uint8), np.ones((7, 7))) == 0)
        a = np.where(ed, np.minimum(sm, M[..., 3]), a)
    # 3 fur tips
    F_ = (a > .97) & (lum > .25) & (warm > .35) & ~P; i = ndi.distance_transform_edt(~F_, return_distances=False, return_indices=True); F = wblur(C, F_.astype(np.float32), 1.6)[i[0], i[1]]; fl_ = F @ LUM; l2 = C @ LUM
    fur = cv2.GaussianBlur(((warm > .42) & (lum > .28) & (a > .9)).astype(np.float32), (0, 0), 5); k = (np.clip((fl_ * .85 - l2) / np.maximum(fl_ * .4, .02), 0, 1) * ((fur > .03) & ~P & (inn == 0) & (a < .97) & (a > 0)) * .85)[..., None]; C = C * (1 - k) + F * k
    o = np.dstack([C, a]); o[a <= .01] = 0; Image.fromarray(np.uint8(np.clip(o, 0, 1) * 255 + .5)).save(R + f'art/{s}_plate.png'); print(s, 'pixels changed', int((np.abs(o - M).max(-1) > 2 / 255).sum()), 'flooded', int(fl.sum()))
