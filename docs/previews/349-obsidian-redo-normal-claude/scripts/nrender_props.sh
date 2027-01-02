#!/bin/sh
# Serial on purpose: two Cycles jobs at once fight over the GPU (47 s each instead of ~4 s). usage: nrender_props.sh [prop ...]
cd /path/to/obsidian-redo; O=masters/nprops; A="res=2048 spp=${SPP:-24} strip=.5"
for p in ${@:-medal watch laptop loupe}; do case $p in watch) X="sec=-1 cx=776 cy=936 r=84";; *) X=;; esac; scripts/nblend.sh $p $O $A $X; done
