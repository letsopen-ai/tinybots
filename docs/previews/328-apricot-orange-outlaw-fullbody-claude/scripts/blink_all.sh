V=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python; $V scripts/blink_sheet.py
$V -c "
from PIL import Image;import numpy as np
ims=[Image.open(f'review/s2/blink_{s}.png') for s in ('idle','working','searching','waiting','done')]
h=[np.array(i.resize((1000,int(i.height*1000/i.width)))) for i in ims]
Image.fromarray(np.vstack(h[:2])).save('review/s2/blA.png');Image.fromarray(np.vstack(h[2:])).save('review/s2/blB.png')"
