# Apricot Orange Outlaw: full-body five-state pack, Claude version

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
| [`idle.webp`](pack/idle.webp) | 47,672 | 4.40 s | 6 | img2webp | q82 |
| [`idle-v2.webp`](pack/idle-v2.webp) | 54,940 | 5.20 s | 11 | img2webp | q82 |
| [`idle-static.webp`](pack/idle-static.webp) | 47,710 | still | 1 | cwebp | q88 |
| [`working.webp`](pack/working.webp) | 502,428 | 5.20 s | 90 | img2webp | q36; first and settle frames q82, body motion q28, top hold q46 |
| [`working-v2.webp`](pack/working-v2.webp) | 410,862 | 5.40 s | 95 | img2webp | q36; first and settle frames q82 |
| [`working-static.webp`](pack/working-static.webp) | 53,474 | still | 1 | cwebp | q88 |
| [`searching.webp`](pack/searching.webp) | 342,744 | 5.40 s | 135 | blockwebp + cwebp | q50; blink q72, first and post-blink frames q82 |
| [`searching-v2.webp`](pack/searching-v2.webp) | 487,480 | 5.60 s | 140 | blockwebp + cwebp | q50; blink q72, first and post-blink frames q82 |
| [`searching-static.webp`](pack/searching-static.webp) | 57,262 | still | 1 | cwebp | q88 |
| [`waiting.webp`](pack/waiting.webp) | 298,422 | 5.48 s | 137 | blockwebp + cwebp | q60; blink q72, first and post-blink frames q82 |
| [`waiting-v2.webp`](pack/waiting-v2.webp) | 415,270 | 5.68 s | 142 | blockwebp + cwebp | q60; blink q72, first and post-blink frames q82 |
| [`waiting-static.webp`](pack/waiting-static.webp) | 59,742 | still | 1 | cwebp | q88 |
| [`done.webp`](pack/done.webp) | 461,214 | 5.20 s | 113 | img2webp | q34; first frame q82, settle frames q78 |
| [`done-v2.webp`](pack/done-v2.webp) | 552,198 | 5.40 s | 115 | img2webp | q34; first frame q82, settle frames q78, blink q54 |
| [`done-static.webp`](pack/done-static.webp) | 52,988 | still | 1 | cwebp | q88 |

Total 3,844,406 bytes: ten loops 3,573,230, five posters 271,176. All files are 512x512 RGBA; every loop is endless. Checksums are in [VERIFY.txt](VERIFY.txt) and [manifest.json](manifest.json).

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

[`scripts/verify_final.py`](scripts/verify_final.py) decoded the 15 files in `pack/`: **229 checks, 0 failed**. Details: [VERIFY.txt](VERIFY.txt), [VERIFY.json](VERIFY.json).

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
- **File size:** the pack is above the ideal of about 3.5 MB, and 6 loops are above the 350 KB target: `working.webp` (502 KB), `working-v2.webp` (411 KB), `searching-v2.webp` (487 KB), `waiting-v2.webp` (415 KB), `done.webp` (461 KB), `done-v2.webp` (552 KB).
- **Softness in motion:** fur in `working` A is visibly softer at 2x zoom while the body moves, then sharpens again. `done` is slightly soft around the fist. The fur also gets softer during the blinks in `working` B and `done` B.
- **Loop seam:** fur texture in `working` changes slightly at the loop point because of compression. Nothing moves, but it is the seam to watch in playback.
- **Amber on orange:** arcs over the fur have little contrast, and on light backgrounds the sparks and arcs are pale.
- **`working` framing:** the body is still about 5% smaller than in the other states, the anvil sits lower than the feet, and the props come within about 10 px of the frame edge. Some sparks come within 2 px. A faint edge of the flash glow can show at the strike.
- **`done`:** the pupils look away from the fist. The fist and the electricity carry the pose.
- **`waiting`:** the hip shift is weak; gaze and hourglass carry the state. Sand levels do not change, the thread is hard to see at 96 px and below, and the glass looks matte on light.
- **Lantern:** the glass is opaque, with small dark slivers beside it on light and slight colour blockiness at high zoom.
