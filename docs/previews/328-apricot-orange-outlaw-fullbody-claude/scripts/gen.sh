#!/bin/zsh
# usage: gen.sh <name> <ref.png> [<ref2.png> ...]   reads prompts/<name>.txt (the verbatim image prompt)
# One headless Grok CLI call -> exactly one native image_edit; result copied to raw/<name>.jpg
set -u
R=/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-characters/apricot-orange
n=$1; shift
mkdir -p $R/gen/$n; cd $R/gen/$n
imgs=$(printf '"%s", ' "$@"); imgs=${imgs%, }
P="Use your native image_edit tool exactly once. Do not use any other generation tool, do not write code, do not edit files. If the tool errors or is unavailable, stop and report the exact error text; do not retry.

image_edit arguments:
- image: [$imgs]
- prompt (verbatim): \"$(cat $R/prompts/$n.txt)\"

When finished report: the saved image's absolute path, the exact tool name and arguments used, and any model id the tool returned."
print -r -- "$P" > $R/prompts/$n.wrapper.txt
t0=$(date +%s)
/Users/cnie/.grok/bin/grok -p "$P" --output-format json --always-approve --no-memory --disable-web-search > $R/logs/gen_$n.json 2> $R/logs/gen_$n.err
rc=$?
/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python $R/scripts/record_gen.py $n $rc $(( $(date +%s)-t0 ))
