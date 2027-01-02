import json
R=[json.loads(l) for l in open('logs/generations.jsonl')]
B='bust on dark 1024'; I='idle_rgb (from idle04)'
V=dict(idle01=(B,'Rejected: identity right, but head/cap too small on a bulky body'),idle02=(B,'Rejected: the cap is missing'),
idle03=('idle01 + '+B,'Rejected: head ratio better, fur flatter and shorter, body tube-like'),idle04=(B,'**SELECTED idle**: bust head ratio, full cap hardware, lids, gaze, mouth, folder, gold rim'),
working01=(I,'**SELECTED working**: hammer flat on anvil, arm free of the body, looks at the work'),working02=(I,'Rejected: arm short and close to the body, upright; ALTERNATE'),
searching01=(I,'**SELECTED searching**: lantern fully clear of the body'),searching02=(I,'Rejected: large lantern over arm and body edge'),searching03=(I,'Rejected: best lean, but lantern meets arm and body edge'),
waiting01=(I,'Rejected: stands straight, hourglass in front of the fur'),waiting02=(I,'Rejected: hourglass itself tilted and over the body'),waiting03=(I,'**SELECTED waiting**: upright hourglass beside the body, head tilt'),
done01=(I,'**SELECTED done**: clean fist without baked arcs'),done02=(I,'Rejected as master: baked arcs. Keep as LOOK REFERENCE for procedural electricity'))
T='| call | input | finished | s | result | USD | verdict |\n|---|---|---|---|---|---|---|\n'
for r in sorted(R,key=lambda r:list(V).index(r['name'])):
    i,v=V[r['name']]; T+=f"| {r['name']} | {i} | {r['finished'][11:]} | {r['seconds'] or 'n/a'} | {r['size'][0]}x{r['size'][1]} jpg | {r['costUSD']:.3f} | {v} |\n"
tot=sum(r['costUSD'] for r in R); n=len(R); print(n,tot,{m for r in R for m in r['models']})
M={s:json.load(open(f'logs/matte_{s}.json')) for s in ['idle','working','searching','waiting','done']}
mt='| state | raw | bbox L,T,R,B | height | margins L,T,R,B | edge px | components |\n|---|---|---|---|---|---|---|\n'+''.join(f"| {s} | {m['src']} | {m['bbox']} | {m['height_pct']}% | {m['margins_LTRB']} | {m['edge_px']} | {len(m['components'])} |\n" for s,m in M.items())
open('prompts/README.md','w').write(f"""# Grok image_edit calls, apricot-orange Stage 1

{n} calls, {n} images, CLI-reported total ${tot:.2f}, model `grok-4.7-build`, no failed calls. `<name>.txt` is the verbatim image prompt, `<name>.wrapper.txt` the exact CLI prompt. Log: `logs/generations.jsonl`.

{T}
- idle01/idle02: a logging bug in my copied gen.sh lost the duration and the true finish time. The images were recovered from the same Grok sessions, not regenerated; the finish time shown is when they were logged.
- The state calls used `gen/idle_rgb_input.png`, a copy of idle_rgb taken before the last cap-edge matte fixes (differences are limited to edge pixels).
""")
ID="""- Shaggy, earless, dome-headed plush monster; head runs into the body without a neck. No animal features, ears, horns, nose or tail.
- Fur: long silky strands, apricot-orange (median about 211,123,58), peach tips, burnt-orange partings.
- Eyes: two huge glossy white globes, smooth apricot felt UPPER lids with a straight edge, no lower lids, black pupils with a small highlight. The bust glances viewer-right.
- **The approved bust HAS a mouth**: one tiny closed glossy black cord in a shallow smirk. It is kept unchanged in every state, done included.
- Cap: distressed black leather, backwards, tan stitching, top button, crown eyelets, strap opening with fur showing, four eyelets, brass buckle and dome studs, embroidered gold bolt, one larger dome stud, short gold curb chain on the cap's viewer-right side, brim to viewer-right.
- Jewelry: only that cap chain, fixed at both ends. No necklace, ring, body chain or charm, so nothing can swing.
- Signature prop: mirror-chrome two-sheet file folder held by the viewer-left paw.
- Rim: thin warm gold line on the cap edge. Accent for bolt and electricity: gold/amber."""
DEF="""- **Folder side**: idle holds it in the viewer-left paw like the bust; the four action states tuck it under the viewer-right arm because the other paw needs the tool. It switches sides on a state change.
- Folder in the action states: its outer edge disappears into a dark fuzzy fur reflection beside the paw. The bust has a milder version of this.
- **Body size differs**: the character is smaller in working, searching and waiting than in idle and done, so there is a size jump.
- Gold rim on the lower body fur is stronger than in the bust (which shows it on the cap only), strongest in done.
- Body fur overall is a little darker than the bust (idle median 198,115,53 against 211,123,58); around the face idle matches within 3/255.
- Feet are plain furry paws without visible toes (the bust shows no feet, so this is invented).
- working: lean is slight; anvil base sits about 30 px below the feet line (perspective); side margins only 36/34 px.
- searching: lean is mild. Flame, glass glow and warm light on fur are baked. Glass is opaque. On light, a few dark slivers remain in the narrow gaps beside the glass.
- waiting: reads as bored through gaze and head tilt; the hip shift is weak. Hourglass is large, covers part of the forearm and touches the body edge at its base. Sand stream is baked. Glass is semi-transparent by matte; on light there are small dark flecks at its rim, at the top of the paw and right of the base plate.
- done: chest-out is subtle, the fist carries the pose; pupils look viewer-right, away from the fist. NO electricity in the master: it must be added in Stage 2.
- On light at 2x and more: thin slightly darker outline on fur tips, 1 px dark line on the anvil."""
open('STATE.md','w').write(f"""# STATE: apricot-orange Outlaw full body (#328)

## Stage 1 DONE, 2027-01-02, Claude (Opus 5.6): art masters. Nothing animated or encoded, no git, refs/ unchanged (md5 checked).

### Identity (read from the approved bust)
{ID}

### Environment
- Python: `/Users/cnie/GitHub/outlaw-anim-preview/work/outlaw-fullbody-claude/venv/bin/python` (shared, read-only use). Grok CLI 1.0.122. Vision helper `refs/foreground_mask` of the repo root.
- `scripts/gen.sh <name> <ref...>` one image_edit call; `scripts/batch.sh name:ref ...` several in parallel (35-50 s each). Prompts are authored in `scripts/prompts_idle.py` and `scripts/prompts_states.py`.
- `scripts/build_all.sh` rebuilds all masters from the raws: `matte.py`, then `tone.py` for the action states. **Run tone.py only once after matte.py**, it is not idempotent.
- `scripts/review_all.py` rebuilds the overview composites; `sheet.py`, `geo.py` make zooms.

### Grok calls ({n}, CLI-reported ${tot:.2f})
{T}
### Masters: `art/<state>_master.png` (straight RGBA 1024), `art/<state>_rgb.png` (opaque on #1d2228)
{mt}
No alpha touches the canvas border.

### Local processing (not generated)
- `matte.py`: Vision silhouette plus colour unmixing for fur and gold rim; leather stays closed; props use hand-set polygons, so **the prop part is valid only for working01, searching01, waiting03**. Hourglass glass is semi-transparent. The soft glow baked around the done fist is removed.
- `tone.py`: the generator returned the action fur 7-12% duller than idle. Fur only is matched to idle (e.g. working 175,104,49 to 195,113,51; idle 197,114,51). Lids, cap, gold, chrome and props are masked out (`review/fur_masks.png`). The strip of fur between the viewer-right eye and the cap is also left untoned.

### Checked by eye
- `review/bust_vs_idle.png`, `faces.png`, `all_states.png`, `<state>_dark_light.png`, `<state>_zoom.png`, `small_sizes.png` (96/64 px), `cands_*.png`.
- All five: no tail, no claws or boots, no necklace/charm, no extra limbs, the bust's own small closed mouth, correct cap hardware.

### Residual defects
{DEF}

### Geometry for Stage 2 (1024 px, read by eye from gridded zooms, about +-5 px; fist and shoulder +-15 px)
- working: hammer head x172-238 y526-670; contact about (205,669); handle from (238,585) to butt (402,560); anvil top y662-680, x38-425; bolt x206-270 y713-832; shoulder about (475,440).
- searching: flame x205-221 y628-690, wick about (213,690); glass x158-268 y590-702; bail held at about (172,440) and (250,422).
- waiting: neck (238,428); stream x235-242 y432-530; lower pile apex (238,532); upper sand surface y338-352.
- done: fist centre about (210,285).

### Next: Stage 2
1. Decide on the folder side and on normalising body scale across states.
2. working: cut arm+paw+hammer, paint the plate behind it, test rotation about the shoulder before timing.
3. searching: flame-free glass plate. waiting: stream-free plate. done: procedural gold arcs, look reference `raw/done02.jpg`.
4. Lid layers use orange felt, not Obsidian's ivory. No charm code is needed.
""")
open('STAGE1_REPORT.md','w').write(f"""# Stage 1 report: apricot-orange

All five still masters are done, matted and checked against the approved bust. {n} Grok image_edit calls, no failures, CLI-reported total ${tot:.2f}.

| state | selected | candidates | master |
|---|---|---|---|
| idle | idle04 | 4 | art/idle_master.png |
| working | working01 | 2 | art/working_master.png |
| searching | searching01 | 3 | art/searching_master.png |
| waiting | waiting03 | 3 | art/waiting_master.png |
| done | done01 | 2 | art/done_master.png |

## Identity
Very close to the bust: head shape, orange felt lids, pupils, cap with all hardware, gold bolt, cap chain and chrome folder all carry over. No tail, claws, necklace or charm in any state.

## Needs your decision
1. **Mouth**: the approved bust has a small closed black smirk. I kept exactly that in all five states, including done, following the rule to keep the bust's own face. If done must have no mouth at all, that state needs another edit.
2. **Chrome folder**: I kept it in every state as this character's signature prop. It changes from the viewer-left paw (idle) to under the viewer-right arm (action states).

## Caveats
{DEF}

## Local corrections
Action-state fur came back 7-12% duller than idle and was colour-matched locally (fur only). The glow baked around the done fist was removed.

## Not done
Animation, WebP encoding, the working rig cut, and any electricity in done. Start with `review/all_states.png` and `review/bust_vs_idle.png`.
""")
