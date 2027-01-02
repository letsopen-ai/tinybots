#!/bin/zsh
# render every loop to loops/*.npy. Two groups, about 10 processes at a time
cd /Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange; V=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python; export OMP_NUM_THREADS=1
$V scripts/plate.py && $V scripts/rig_working.py > /dev/null || exit 1
$V scripts/loop_searching.py searching & $V scripts/loop_searching.py searching_v2 & $V scripts/loop_waiting.py waiting & $V scripts/loop_waiting.py waiting_v2 & $V scripts/loop_done.py done done_v2 & wait
$V scripts/loop_working.py working & $V scripts/loop_working.py working_v2 & wait
