"""every STORED decoded frame of each loop on one sheet (A on dark, B on light) -> previews/sheets/<loop>_every_frame.png"""
import sys
from multiprocessing import Pool
from previews import *
BOX = dict(idle=(70, 20, 460, 480), working=(0, 40, 512, 495), searching=(40, 20, 480, 480), waiting=(30, 20, 490, 480), done=(0, 20, 460, 480))
def one(n):
    s = n.split('-')[0]; fr, du = load(n); T = np.cumsum([0] + du[:-1]) // 40; b = BOX[s]; bg = LIGHT if n.endswith('v2') else DARK
    save(grid([cell(f, bg, str(t), b, 158 / (b[2] - b[0]), 10) for f, t in zip(fr, T)], 12), f'sheets/{n}_every_frame.png', 256)
if __name__ == '__main__':
    with Pool(5) as p: p.map(one, ANIM)
