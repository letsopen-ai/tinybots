"""Boxes (x0,y0,x1,y1) in the 512 px output: the bust's own smirk, the cap chain with the free space below it; and a tick with shut eyes per loop."""
MOUTH = dict(idle=(240, 216, 306, 256), working=(304, 208, 360, 246), searching=(246, 205, 302, 242), waiting=(264, 208, 322, 248), done=(253, 198, 312, 240))
CHAIN = dict(idle=(315, 95, 395, 185), working=(380, 110, 460, 195), searching=(346, 95, 430, 185), waiting=(356, 100, 440, 200), done=(316, 90, 392, 180))
SHUT = {'idle': 56, 'working-v2': 97, 'searching': 89, 'waiting': 67, 'done-v2': 69}
