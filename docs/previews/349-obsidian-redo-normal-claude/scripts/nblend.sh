#!/bin/sh
# nblend.sh <prop> <out_dir> [k=v ...]
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup -noaudio -P /path/to/obsidian-redo/scripts/nprops.py -- "$@" 2>&1 | grep -E "Error|error|Traceback|line|Saved|font|cpu" | grep -v "^$"
