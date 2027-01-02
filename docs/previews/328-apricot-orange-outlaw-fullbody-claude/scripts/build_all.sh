#!/bin/zsh
# rebuild the five masters from the selected raws (about 15 s, parallel)
cd /Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange
V=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python
b(){ $V scripts/matte.py $PWD/raw/$2.jpg $1 | tail -1; n=$1; if [ $1 != idle ]; then while [ ! -f logs/.idle_ok ]; do sleep .2; done; $V scripts/tone.py $n; else touch logs/.idle_ok; fi; shift 2; $V scripts/sheet.py $n $@; }
rm -f logs/.idle_ok
b idle idle04 270,40 190,280 130,540 680,180 480,760 &
b working working01 20,620 160,500 230,640 500,60 480,720 &
b searching searching01 100,370 100,530 300,200 640,500 330,740 &
b waiting waiting03 110,220 110,400 180,410 400,80 640,480 &
b done done01 100,150 110,300 220,280 640,500 300,760 &
wait
rm -f logs/.idle_ok
