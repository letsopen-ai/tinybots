"""idle A (single blink) / B (double blink) + poster."""
import json
from animlib import *
BLINK = [.58, 1., .60, .17]                       # 4 x 40 ms = 160 ms: fast close, brief shut, slower open
st = load_state('idle'); rest = down512(st.frame(), box=FINAL_BOX['idle'])
F = [down512(st.frame((m, m)), box=FINAL_BOX['idle']) for m in BLINK]
LOOPS = dict(
    idle=([rest] + F + [rest], [2200] + [40] * 4 + [2040]),                                   # 4.40 s
    idle_v2=([rest] + F + [rest] + F + [rest], [2320] + [40] * 4 + [160] + [40] * 4 + [2400]))
if __name__ == '__main__':
    log = {}
    for n, (f, d) in LOOPS.items():
        o = R + 'pack/' + n.replace('_', '-') + '.webp'; b = encode(f, d, o, q=82)
        log[n] = dict(bytes=b, durations=d, total_ms=sum(d), closures=BLINK)
    log['idle_static'] = dict(bytes=encode_static(rest, R + 'pack/idle-static.webp'))
    json.dump(log, open(R + 'logs/loops_idle.json', 'w'), indent=1); print(json.dumps(log))
