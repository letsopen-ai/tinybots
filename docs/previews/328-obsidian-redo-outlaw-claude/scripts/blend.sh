#!/bin/sh
# blend.sh <prop> <out_dir> [k=v ...]
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup -noaudio -P /Users/cnie/GitHub/obsidian-redo/scripts/props.py -- "$@" 2>&1 | grep -E "Error|error|Traceback|line|Saved|font|cpu" | grep -v "^$"
