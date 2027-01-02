#!/bin/zsh
# loops/*.npy -> pack/*.webp, independent encodes side by side
cd /Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange; V=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python
for n in working working_v2 static; do $V scripts/encode_working.py $n & done; for n in done done_v2 static; do $V scripts/encode_done.py $n & done; $V scripts/loop_idle.py > /dev/null & wait
for n in searching searching_v2 searching_static waiting waiting_v2 waiting_static; do $V scripts/encode_s5.py $n & done; wait; ls -l pack | awk '{s+=$5; print $5,$9} END {print s}'
