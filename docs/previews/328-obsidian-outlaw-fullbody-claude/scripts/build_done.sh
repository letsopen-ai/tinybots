#!/bin/sh
# Rebuild done A, B (in parallel) and the poster.
set -e; cd "$(dirname "$0")"; P=../venv/bin/python
go(){ $P loop_done.py $1 && $P encode_done.py $1; }
go done & a=$!; go done_v2 & b=$!; wait $a; wait $b
$P encode_done.py static
