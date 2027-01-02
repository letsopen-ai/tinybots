"""Eye geometry overlays, geom/<state>.json and blink sheets for every state."""
import json, sys
from animlib import *
LV = (0, .3, .6, 1.)
rows = []
for s in (sys.argv[1:] or STATES):
    st = load_state(s); g = [e.geom for e in st.eyes]; json.dump(dict(state=s, eyes=dict(viewer_left=g[0], viewer_right=g[1])), open(R + f'geom/{s}.json', 'w'), indent=1)
    x0 = EYES[s][0]['box'][0] - 30; x1 = EYES[s][1]['box'][2] + 30; y0 = min(e['box'][1] for e in EYES[s]) - 25; y1 = max(e['box'][3] for e in EYES[s]) + 25
    k = 3
    ov = cv2.resize(np.uint8(st.master[y0:y1, x0:x1, :3] * 255), None, fx=k, fy=k, interpolation=3).copy()
    for e in st.eyes:
        oy, ox = e.sl[0].start - y0, e.sl[1].start - x0
        for f, c in ((e.v - e.r0, (255, 60, 60)), (e.v - e.r1, (60, 220, 60)), ((np.hypot(e.nx, e.ny) - 1) * 60, (0, 220, 255)), (.5 - e.pupil.astype(np.float32), (255, 220, 0))):
            b = cv2.resize(f.astype(np.float32), None, fx=k, fy=k, interpolation=1); ed = np.zeros(b.shape, bool)
            ed[:-1] |= (b[:-1] * b[1:]) < 0; ed[:, :-1] |= (b[:, :-1] * b[:, 1:]) < 0
            ed &= cv2.resize(((np.abs(e.nn) < .999)).astype(np.float32), None, fx=k, fy=k) > .5
            ov[oy * k:oy * k + b.shape[0], ox * k:ox * k + b.shape[1]][ed] = c
    Image.fromarray(ov).save(R + f'review/s3_eyegeom_{s}.png')
    fr = [st.frame((m, m)) for m in LV]
    big = np.vstack([np.hstack([np.uint8(np.clip(on_bg(f, DARK), 0, 1)[y0:y1, x0:x1] * 255) for f in fr[i:i + 2]]) for i in (0, 2)])
    Image.fromarray(cv2.resize(big, None, fx=2, fy=2, interpolation=3)).save(R + f'review/s3_blink1024_{s}.png')
    d5 = [down512(f) for f in fr]
    rows.append(np.hstack([comp8(d5[i], bg)[10:250, 110:420] for bg in (DARK, LIGHT) for i in (0, 2, 3)]))
    print(s, [(x['centre'],x['semi_axes'],x['corner_overhang'],x['pupil_box']) for x in g]); print(np.round(st.eyes[0].prof[10:28],2))
if len(sys.argv) < 2: Image.fromarray(np.vstack(rows)).save(R + 'review/s3_blink512_all.png')
