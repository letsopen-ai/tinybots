"""geom/<state>.json and blink sheets for every state (rig geometry overlay + lids at several closures)."""
import sys
from animlib import *
LV = (0, .3, .6, 1.)
for s in (sys.argv[1:] or STATES):
    st = load_state(s); g = [e.geom for e in st.eyes]; json.dump(dict(state=s, eyes=dict(viewer_left=g[0], viewer_right=g[1])), open(R + f'geom/{s}.json', 'w'), indent=1)
    b = [e['box'] for e in EYES[s]]; x0, x1 = b[0][0] - 25, b[1][2] + 25; y0, y1 = min(q[1] for q in b) - 20, max(q[3] for q in b) + 20
    ov = st.frame()
    for e in st.eyes:
        for f, c in ((e.v - e.r0, (1, 0, 0)), (e.v - e.r1, (0, 1, 0)), (e.shell, (0, .9, 1)), (.5 - e.pupil.astype(np.float32), (1, .9, 0))):
            ed = np.zeros(f.shape, bool); ed[:-1] |= f[:-1] * f[1:] < 0; ed[:, :-1] |= f[:, :-1] * f[:, 1:] < 0; ov[e.sl][..., :3][ed & (np.abs(e.nn) < 1)] = c
    fr = [ov] + [st.frame((m, m)) for m in LV[1:]]
    im = np.vstack([np.hstack([np.uint8(np.clip(on_bg(f, DARK), 0, 1)[y0:y1, x0:x1] * 255) for f in fr[i:i + 2]]) for i in (0, 2)])
    Image.fromarray(cv2.resize(im, None, fx=2, fy=2, interpolation=3)).save(R + f'review/s2/blink_{s}.png'); print(s, [(x['centre'], x['half_width'], x['rim_columns_used'], x['pupil_box']) for x in g])
