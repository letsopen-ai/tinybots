"""README.md and issue-comment.md, with all numbers taken from VERIFY.json"""
import json, os
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + '/'; N = '328-apricot-orange-outlaw-fullbody-claude'; D = R + f'deliver/{N}/'
v = json.load(open(D + 'VERIFY.json')); T = v['totals']; F = {f['file']: f for f in v['files']}; c = lambda n: f'{n:,}'; kb = lambda f: round(F[f]['bytes'] / 1000)
enc = {'idle': ('img2webp', 'q82'), 'working': ('img2webp', 'q36; first and settle frames q82, body motion q28, top hold q46'), 'working-v2': ('img2webp', 'q36; first and settle frames q82'), 'searching': ('blockwebp + cwebp', 'q50; blink q72, first and post-blink frames q82'), 'waiting': ('blockwebp + cwebp', 'q60; blink q72, first and post-blink frames q82'), 'done': ('img2webp', 'q34; first frame q82, settle frames q78'), 'done-v2': ('img2webp', 'q34; first frame q82, settle frames q78, blink q54')}
rows = []
for n, f in F.items():
    s = n[:-5]; e, q = ('cwebp', 'q88') if 'static' in s else enc.get(s) or enc[s.split('-')[0]]
    rows.append(f"| [`{n}`](pack/{n}) | {c(f['bytes'])} | {'still' if not f['duration_ms'] else '%.2f s' % (f['duration_ms'] / 1000)} | {f['frames']} | {e} | {q} |")
tab = '\n'.join(rows); nf = len(v['failed']); heavy = [n for n, f in F.items() if f['bytes'] > 350000]
open(D + 'README.md', 'w').write(f'''# Apricot Orange Outlaw: full-body five-state pack, Claude version

Issue: [#328](https://github.com/letsopen-ai/tinybots/issues/328)

**Preview only, for owner alignment. Docs-only: do not merge or wire into the app.**

Five states (idle, working, searching, waiting, done), each with an A loop, a B loop and a still poster: 15 transparent 512x512 WebP files. Made with the method approved for Obsidian. The approved bust is the identity reference and was not changed.

![Five posters on dark](previews/posters_on_dark.png)

## States

| state | pose and prop | A loop | B loop |
|---|---|---|---|
| idle | arms relaxed, chrome folder in the paw | one blink | quick double blink |
| working | hammer on an anvil with a glowing amber bolt | one heavy strike at 2.00 s, squint on impact | two lighter taps at 1.84 and 2.20 s, blink later |
| searching | holds out a lit brass storm lantern | calm flame, one swell, one blink | gusty flame, two flare-ups, one escaping ember, double blink |
| waiting | holds a brass hourglass, looks sideways | steady trickle, one blink | denser trickle, double blink, glint on the brass |
| done | raised fist with amber and gold electricity | wink with one surge | two surges, then a slow blink with both eyes |

How the owner's corrections for Obsidian carry over:

- **Mouth:** apricot's own small closed black smirk from the bust, the same in every state including `done`. No other mouth, no grin. [Faces with eyes open and shut](previews/closeups/faces_open_and_shut_all_states.png)
- **No tail, no claws, no loose charm.** The cap chain is fixed at both ends and does not swing. [Chain close-up](previews/closeups/cap_chain_all_states.png), [all states with shadows lifted](previews/closeups/all_states_lifted_no_tail.png)
- **Lightning, fire and sand never freeze:** they change on every stored frame. [Bolt at rest](previews/closeups/working_rest_live_bolt.png), [flame](previews/closeups/searching_flame.png), [sand](previews/closeups/waiting_sand.png), [electricity](previews/closeups/done_electricity.png)
- **The hammer really strikes:** rest, lift, strike, sparks, recoil. [Strike phases](previews/working_strike_phases.png)

## Files

| file | bytes | length | stored frames | encoder | lossy quality |
|---|---:|---:|---:|---|---|
{tab}

Total {c(T['total_bytes'])} bytes: ten loops {c(T['animated_bytes'])}, five posters {c(T['poster_bytes'])}. All files are 512x512 RGBA; every loop is endless. Checksums are in [VERIFY.txt](VERIFY.txt) and [manifest.json](manifest.json).

## Previews

- Posters [on dark](previews/posters_on_dark.png) and [on light](previews/posters_on_light.png)
- [Approved bust next to the new idle](previews/approved_bust_vs_fullbody.png)
- [96 and 64 px check](previews/small_size_check_96_64.png)
- Strike phases [on dark](previews/working_strike_phases.png) and [on light](previews/working_strike_phases_light.png)
- [`previews/closeups/`](previews/closeups), [`previews/gifs/`](previews/gifs) and [`previews/sheets/`](previews/sheets), which also has every stored frame of each loop (`*_every_frame.png`)

Everything in `previews/` was made from the decoded final WebP files, except the approved bust in the comparison. The GIFs are 320 px on `#1d2228` and, like the sheets, use reduced palettes, so their colours are a little duller.

## How it was made

- **Claude Opus 5.6** through Claude Code wrote the prompts and all matting, animation, encoding, verification and preview code.
- **Source stills:** Grok Build CLI 1.0.122, native `image_edit` tool, model recorded by the CLI as `grok-4.7-build`. 14 calls, 14 images, none failed, CLI-reported cost $1.31. Five were selected. Prompts and call log: [`prompts/`](prompts/README.md).
- **Animation:** Python 3.14.3 with numpy, OpenCV 5.1.0, Pillow and scipy ([versions](scripts/requirements.txt)). Eyelids, hammer arm, lightning, sparks, flame and sand are procedural and repeatable. No image was generated per frame.
- **Eyelids:** apricot's lids have nearly the same colour and brightness as the fur, so the rig finds the eye by colour and extends the character's own smooth orange felt.
- **Encoding:** `img2webp` and `cwebp` 1.6.0. `searching` and `waiting` use [`blockwebp.py`](scripts/blockwebp.py), our own writer around `cwebp`.
- **Size matching:** each state was scaled and aligned inside the single 1024 to 512 px downsample, by 0.97 (idle) to 1.055 (waiting).
- No AI video, no morphing between AI images, no other agents or subagents, no app code.

The scripts keep their original absolute paths and need the 1024 px source art, which is not included. They document the process and will not run from this folder alone. Key numbers are in [`logs/`](logs).

## Verification

[`scripts/verify_final.py`](scripts/verify_final.py) decoded the 15 files in `pack/`: **{v['checks_run']} checks, {nf} failed**. Details: [VERIFY.txt](VERIFY.txt), [VERIFY.json](VERIFY.json).

- Size, RGBA, loop flag, duration and frame count are as designed; all corners are transparent.
- Each poster matches frame 0 of both its loops within compression noise.
- Lightning, flame and sand change on every stored frame. The longest hold is 80 ms in `working` and `done`, 40 ms in `searching` and `waiting`.
- The smirk keeps its size in every frame. It and the cap chain stay in place, and nothing new appears outside the poster silhouette except in the effect areas.

Limits of these checks:

- For `working`, the position, silhouette and drift checks cover only frames where the body is at rest.
- Likeness, and the absence of a tail, claws or charm in the posters, were judged by eye.
- During development the smirk and chain checks first failed because their boxes included part of the blinking eyes. The boxes were corrected to exclude the eyes; the limits were not loosened.
- **Nobody has watched the loops in real-time playback or in a browser.** Motion was judged from decoded frames.

## Known limits

- **Folder side:** the chrome folder is in the viewer-left paw in `idle`, as on the bust, and under the other arm in the four action states. It jumps sides on a state change. Accepted for now.
- **Likeness:** the art is newly generated, not an extension of the bust's pixels. The body fur is a little darker than on the bust and the gold rim on the lower body is stronger. The feet are invented, because the bust shows none.
- **Folder edge:** in the action states a dark, fuzzy fur reflection sits next to the paw, stronger than on the bust.
- **File size:** the pack is above the ideal of about 3.5 MB, and {len(heavy)} loops are above the 350 KB target: {', '.join(f'`{n}` ({kb(n)} KB)' for n in heavy)}.
- **Softness in motion:** fur in `working` A is visibly softer at 2x zoom while the body moves, then sharpens again. `done` is slightly soft around the fist. The fur also gets softer during the blinks in `working` B and `done` B.
- **Loop seam:** fur texture in `working` changes slightly at the loop point because of compression. Nothing moves, but it is the seam to watch in playback.
- **Amber on orange:** arcs over the fur have little contrast, and on light backgrounds the sparks and arcs are pale.
- **`working` framing:** the body is still about 5% smaller than in the other states, the anvil sits lower than the feet, and the props come within about 10 px of the frame edge. Some sparks come within 2 px. A faint edge of the flash glow can show at the strike.
- **`done`:** the pupils look away from the fist. The fist and the electricity carry the pose.
- **`waiting`:** the hip shift is weak; gaze and hourglass carry the state. Sand levels do not change, the thread is hard to see at 96 px and below, and the glass looks matte on light.
- **Lantern:** the glass is opaque, with small dark slivers beside it on light and slight colour blockiness at high zoom.
''')
B = f'https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/{N}/docs/previews/{N}/previews/'; G = f'https://github.com/letsopen-ai/tinybots'; P = f'preview/{N}/docs/previews/{N}'
g = lambda s: f'| {s} | <img src="{B}gifs/{s}.gif" width="220"> | <img src="{B}gifs/{s}-v2.gif" width="220"> |'
t2 = '\n'.join(f"| {s} | {kb(s + '.webp')} KB, {F[s + '.webp']['duration_ms'] / 1000:.2f} s | {kb(s + '-v2.webp')} KB, {F[s + '-v2.webp']['duration_ms'] / 1000:.2f} s | {kb(s + '-static.webp')} KB | {w} |" for s, w in (('idle', 'blink / double blink'), ('working', 'one heavy strike / two lighter taps'), ('searching', 'calm flame / gusty flame with an ember'), ('waiting', 'steady trickle / denser trickle with a glint'), ('done', 'wink with a surge / two surges, slow blink')))
open(D + 'issue-comment.md', 'w').write(f'''## Apricot Orange Outlaw: full-body five-state preview (Claude version)

Apricot Orange now has all five states, each with two loops and a poster, made with the method approved for Obsidian. It keeps its own small closed smirk from the approved bust in every state, and there is no tail, claws or hanging charm.

![Five states on dark]({B}posters_on_dark.png)

| state | A | B |
|---|---|---|
{chr(10).join(g(s) for s in ('idle', 'working', 'searching', 'waiting', 'done'))}

Next to the approved bust:
![Bust comparison]({B}approved_bust_vs_fullbody.png)

Hammer strike, phase by phase:
![Strike phases]({B}working_strike_phases.png)

Faces with eyes open and shut, same smirk throughout:
![Faces]({B}closeups/faces_open_and_shut_all_states.png)

More: [posters on light]({B}posters_on_light.png), [96 and 64 px]({B}small_size_check_96_64.png), [flame]({B}closeups/searching_flame.png), [sand]({B}closeups/waiting_sand.png), [electricity]({B}closeups/done_electricity.png)

| state | A loop | B loop | poster | what happens (A / B) |
|---|---|---|---|---|
{t2}

Total {c(T['total_bytes'])} bytes. {v['checks_run']} automated checks on the decoded files, {nf} failed.

**Please look at**
- The chrome folder changes sides between `idle` and the action states (accepted for now).
- {len(heavy)} loops are above the 350 KB target; the largest is {max(kb(n) for n in heavy)} KB.
- Amber arcs have little contrast over orange fur and look pale on light backgrounds.
- Fur gets softer while the body moves in `working`, then sharpens again.
- **The loops have not been watched in real-time playback or in a browser**, only as decoded frames.

**How it was made:** Claude Opus 5.6 through Claude Code wrote the prompts and all code. Source stills come from Grok Build CLI `image_edit` (`grok-4.7-build`, 14 calls, $1.31 reported). Eyelids, hammer, lightning, flame and sand are animated by code; no AI video and no per-frame generation.

Branch `preview/{N}`, commit `{{{{COMMIT}}}}`: [15 WebP files]({G}/tree/{P}/pack), [README with all known limits]({G}/blob/{P}/README.md)

Preview only: docs-only branch, no app code, no merge.
''')
