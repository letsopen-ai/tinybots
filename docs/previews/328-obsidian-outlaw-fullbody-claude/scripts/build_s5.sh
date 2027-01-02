#!/bin/sh
# Rebuild searching + waiting: A and B of both states in parallel, then the posters.
set -e; cd "$(dirname "$0")"; P=../venv/bin/python
go(){ $P loop_$1.py $2 && $P encode_s5.py $2; }
go searching searching & a=$!; go searching searching_v2 & b=$!; go waiting waiting & c=$!; go waiting waiting_v2 & d=$!; wait $a; wait $b; wait $c; wait $d
$P encode_s5.py searching_static; $P encode_s5.py waiting_static
