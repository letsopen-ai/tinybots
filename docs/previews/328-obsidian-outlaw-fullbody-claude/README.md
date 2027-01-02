# Obsidian Outlaw: full-body five-state pack, Claude version

Issue: [#328](https://github.com/letsopen-ai/tinybots/issues/328)

**Preview only, for owner alignment. Docs-only: do not merge or wire into the app.**

Five states (idle, working, searching, waiting, done), each with an A loop, a B loop and a still poster: 15 transparent 512x512 WebP files. The approved bust is the identity reference and was not changed.

![Five posters on dark](previews/posters_on_dark.png)

## Latest correction: the extra star is gone

The previous version of this set (commit `fe2d100b`) had a small silver star hanging from the ring at the end of the gold chain. The owner found it redundant and physically unconvincing, so it is removed from all five states, both loops and the posters, together with its swing after the hammer hits.

The gold chain, its link and its ring stay, and so does the star pendant on the silver necklace. [Close-up of the ring in all five states](previews/closeups/ring_on_chain_all_states.png)

Nothing else was redrawn or retimed. Before encoding, every frame of all ten loops is pixel-identical to the previous version outside a small box around the old star. All 15 files were encoded again, so compression noise differs slightly.

## Earlier corrections

Compared with the previous set on `preview/328-obsidian-outlaw-fullbody` (made with Antigravity):

| correction | this version |
|---|---|
| No tail | None in any state. [All states with shadows lifted](previews/closeups/all_states_lifted_no_tail_no_mouth.png) |
| No mouth in the last image | None in any state; below the eyes there is only fur. [`done` close-up](previews/closeups/done_face_no_mouth.png) |
| Lightning and fire must not freeze | Both are drawn by code and change on every stored frame, also while the character rests. [Bolt at rest](previews/closeups/working_rest_live_bolt.png), [electricity](previews/closeups/done_electricity.png), [flame](previews/closeups/searching_flame.png) |
| A raised hammer that never strikes looks odd | The hammer rests on the anvil, lifts, strikes, throws sparks and recoils. [Strike phases](previews/working_strike_phases.png) |

Also new: all art was regenerated from the approved bust, the sand in the hourglass really falls, and the character is about the same size in all five states.

## States

| state | pose and prop | A loop | B loop |
|---|---|---|---|
| idle | arms relaxed | one blink | quick double blink |
| working | hammer on an anvil with a glowing bolt | one heavy strike at 2.00 s, squint on impact | two lighter taps at 1.84 and 2.20 s, blink later |
| searching | holds out a lit brass storm lantern | calm flame, one soft swell, one blink | gusty flame, two flare-ups, one escaping ember, double blink |
| waiting | holds a brass hourglass, looks sideways | steady trickle, one blink | denser trickle, double blink, glint on the brass |
| done | raised fist with violet and gold electricity | wink with one surge | two surges, then a slow blink with both eyes |

## Files

| file | bytes | length | stored frames | encoder | lossy quality |
|---|---:|---:|---:|---|---|
| [`idle.webp`](pack/idle.webp) | 46,106 | 4.40 s | 6 | img2webp | q82 |
| [`idle-v2.webp`](pack/idle-v2.webp) | 51,868 | 5.20 s | 11 | img2webp | q82 |
| [`idle-static.webp`](pack/idle-static.webp) | 48,558 | still | 1 | cwebp | q88 |
| [`working.webp`](pack/working.webp) | 528,718 | 5.20 s | 90 | img2webp | q36; first and settle frames q82, body motion q28, top hold q46 |
| [`working-v2.webp`](pack/working-v2.webp) | 511,216 | 5.40 s | 95 | img2webp | q36; first and settle frames q82, body motion q28 |
| [`working-static.webp`](pack/working-static.webp) | 53,680 | still | 1 | cwebp | q88 |
| [`searching.webp`](pack/searching.webp) | 390,714 | 5.40 s | 135 | blockwebp + cwebp | q68; first and post-blink frames q82 |
| [`searching-v2.webp`](pack/searching-v2.webp) | 444,344 | 5.60 s | 140 | blockwebp + cwebp | q68; first and post-blink frames q82 |
| [`searching-static.webp`](pack/searching-static.webp) | 53,636 | still | 1 | cwebp | q88 |
| [`waiting.webp`](pack/waiting.webp) | 111,610 | 5.48 s | 137 | blockwebp + cwebp | q74; first and post-blink frames q82 |
| [`waiting-v2.webp`](pack/waiting-v2.webp) | 125,064 | 5.68 s | 142 | blockwebp + cwebp | q74; first and post-blink frames q82 |
| [`waiting-static.webp`](pack/waiting-static.webp) | 46,312 | still | 1 | cwebp | q88 |
| [`done.webp`](pack/done.webp) | 373,552 | 5.20 s | 113 | img2webp | q36; first frame q82 |
| [`done-v2.webp`](pack/done-v2.webp) | 420,356 | 5.40 s | 115 | img2webp | q36; first frame q82 |
| [`done-static.webp`](pack/done-static.webp) | 52,254 | still | 1 | cwebp | q88 |

Total 3,257,988 bytes: ten loops 3,003,548, five posters 254,440. All files are 512x512 RGBA; every loop is endless. Checksums are in [VERIFY.txt](VERIFY.txt) and [manifest.json](manifest.json).

## Previews

- Posters [on dark](previews/posters_on_dark.png) and [on light](previews/posters_on_light.png)
- [Approved bust next to the new idle](previews/approved_bust_vs_fullbody.png). The light row uses the older transparent export of the bust, which still has glossier eyelids.
- [96 and 64 px check](previews/small_size_check_96_64.png)
- Strike phases [on dark](previews/working_strike_phases.png) and [on light](previews/working_strike_phases_light.png)
- [`previews/closeups/`](previews/closeups), [`previews/sheets/`](previews/sheets) (decoded frames of every loop) and [`previews/gifs/`](previews/gifs)

The GIFs are 320 px previews on `#1d2228`, not deliverables. GIFs, sheets and strike phases use reduced palettes, so their colours are slightly duller than the WebPs.

## How it was made

- **Claude Opus 5.6** through Claude Code on `cnie-macmini-kun` wrote the art direction, all prompts, and all matting, animation, encoding, verification and preview code.
- **Source stills:** Grok Build CLI 1.0.122 (`/Users/cnie/.grok/bin/grok`), native `image_edit` tool. The CLI log records the model `grok-4.7-build`; the image tool itself returned no model id. There were 22 calls and 20 images (two calls failed with a network error and were repeated), with a CLI-reported cost of $2.00. Every output was a still JPEG. Prompts and the call log are in [`prompts/`](prompts/README.md).
- **Cut-out:** macOS Vision foreground mask plus our own edge and glow recovery.
- **Star removal:** no new image generation. Each state already had a version of its art without the star, with the fur behind it filled from nearby fur and the hidden bottom of the ring redrawn from the ring itself. Everything is now built from that version.
- **Animation:** Python 3.14.3 with numpy, OpenCV, Pillow and scipy ([versions](scripts/requirements.txt)). Eyelids, hammer arm, lightning, sparks, flame and sand are all procedural and repeatable.
- **Encoding:** `img2webp` and `cwebp` 1.6.0. `searching` and `waiting` use [`blockwebp.py`](scripts/blockwebp.py), because `img2webp` left coloured specks in slowly changing glow.
- **Size matching:** `working` and `searching` were drawn about 6% smaller than the others. Both are scaled by 1.043 inside the single 1024 to 512 px downsample, which brings the bodies from about 844 and 847 px to about 880 and 883 px at 1024 scale (the others are 898 to 904). Both were also moved so that their lowest point lines up with `waiting`.
- No AI video, no morphing between AI images, no other agents or subagents, and no app code.

`charm.py`, `charm_state.py`, `export_plate.py` and `build_state.sh` are historical: they split the star from the generated art and produced the star-free stills. The current build does not run them.

The scripts keep their original absolute paths and need the 1024 px source art, which is not included here. They document the process and will not run from this folder alone.

## Verification

[`scripts/verify_final.py`](scripts/verify_final.py) decoded the 15 files in `pack/`: **219 checks, 0 failed**. Full numbers are in [VERIFY.txt](VERIFY.txt) and [VERIFY.json](VERIFY.json).

- Size, RGBA, loop flag, duration and frame count are as designed. All corners are transparent.
- No trace of the star in any decoded frame. The same test on the previous pack does find it.
- Each poster matches frame 0 of both its loops within compression noise.
- Lightning, flame and sand change on every stored frame. The longest hold is 80 ms in `working` and `done`, and 40 ms in `searching` and `waiting`.
- The cap and feet shift by less than 0.1 px outside the strike, and nothing new appears outside the poster silhouette except in the effect areas.
- The fur where a mouth would be stays the same as in frame 0, within compression noise.

Limits of these checks:

- For `working`, the drift, silhouette and face checks cover only the frames where the body is at rest.
- That the posters have no tail or mouth, and that the fur where the star hung looks natural, was judged by eye.
- **Nobody has watched the loops in real-time playback or in a browser.** Motion was judged from decoded frames.

## Known limits

- **Likeness:** the art is newly generated, not an extension of the bust's pixels. The fur is a little finer and more even, the bolt patch is slightly more satin, and the toes are smooth dark nubs.
- **File size:** `working` is the heaviest state at 529 and 511 KB, above the 350 KB target. It was 600 and 576 KB with the star: without the swing, 8 (A) and 9 (B) more quiet frames after the strike are held for 80 ms instead of 40, so the lightning updates a little less often there. The biggest saving would be to drop the body lean during the strike.
- **Softness in motion:** fur in `working` gets visibly softer at 2x zoom while the body moves, and during the B blink, then sharpens again. `done` is slightly soft around the fist.
- **Loop seam:** the fur texture in `working` changes slightly at the loop point because of compression. Nothing moves, but it is the seam to watch in playback.
- **Light backgrounds:** white lightning and spark cores lose contrast; the violet and gold glow carries the shape. Small dark tufts show outside the violet rim at the ears, as on the approved bust.
- **Effects are 2D overlays:** some short arcs look laid on the fur at high zoom. Faint rings can show around the strike flash.
- **Tight framing in `working`:** the anvil and the far arm come within about 6 to 12 px of the frame edge, and one spark within 5 px. Nothing is cut off. A few strike frames carry invisible glow (alpha up to 3 of 255) at the border.
- **Small sizes:** at 96 px and below the falling sand hardly shows. The states still read by prop.
- **Lantern:** slight colour blockiness remains in the glass and burner at 4x zoom. The ember is about 3 px.
- **Pose:** `waiting` stands almost like `idle`; the hourglass and the sideways look carry the state. The sand levels do not change.
