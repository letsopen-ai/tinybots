#!/bin/sh
# Rebuild rig layers, working A + B (parallel) and the poster.
set -e; cd "$(dirname "$0")"; P=../venv/bin/python; $P rig_working.py
go(){ $P loop_working.py $1 && $P encode_working.py $1; }
go working & a=$!; go working_v2 & b=$!; wait $a; wait $b
$P encode_working.py static
