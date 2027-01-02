#!/bin/zsh
# batch.sh name:ref ...  parallel generation, one image_edit per name
cd /Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange
for a in "$@"; do n=${a%%:*}; r=${a#*:}; [ "$r" = "$a" ] && r=art/idle_rgb.png; scripts/gen.sh $n $PWD/$r > logs/run_$n.out 2>&1 & done; wait
for a in "$@"; do n=${a%%:*}; echo $n $(grep -E '"(rc|seconds|costUSD|out|error|text)"' logs/run_$n.out | tr -d '\n' | sed 's#/Users.*/raw#raw#'); done
