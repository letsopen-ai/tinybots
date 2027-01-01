# Obsidian — full animated **Outlaw** pack (preview, not merged)

Issue: letsopen-ai/tinybots#328 · Phase 1 deliverable · machine: `cnie-macmini-kun`

Full replacement-shaped pack for the existing Obsidian bot actor art: **5 states × (animated A `<state>.webp`, animated B `<state>-v2.webp`, static poster `<state>-static.webp`) = 10 animated loops + 5 posters**, all 512×512 RGBA WebP, loop 0, transparent background.

Prototype/docs-only branch `preview/328-obsidian-full-set`. No app code changed. **Nothing merged to main** — owner reviews first. Original animated assets (`packages/web/public/assets/bots/obsidian/*`) were used only as a reference for what the five states mean; none of their pixels or pose bugs are in this pack.

![Outlaw rests](previews/sheets/00_outlaw_overview_rest.png)

Animated GIF previews (384 px, dark `#1d2228` background, for easy viewing): `previews/gifs/<name>.gif` for all ten loops. Full decoded-frame contact sheets with per-frame durations/MAD: `previews/sheets/<name>.png`. The transparent lossy WebP files in `pack/outlaw/` are the reference-quality deliverables.

## Files

| File | Type | Bytes | Canvas | Encoded frames | Loop | Duration | Notes |
|---|---|---:|---|---:|---:|---:|---|
| `idle.webp` | anim A | 117,568 | 512×512 RGBA | 10 | 0 | 4000 ms | accepted v2 single natural blink (unchanged from approved prototype) |
| `idle-v2.webp` | anim B | 134,348 | 512×512 RGBA | 18 | 0 | 4000 ms | double-blink gesture mix, slower/longer hold (q94) |
| `working.webp` | anim A | 231,464 | 512×512 RGBA | 19 | 0 | 4800 ms | blink → gold glint sweep → violet rim pulse |
| `working-v2.webp` | anim B | 229,454 | 512×512 RGBA | 18 | 0 | 4800 ms | reverse glint → stronger rim pulse → blink |
| `searching.webp` | anim A | 245,154 | 512×512 RGBA | 19 | 0 | 4400 ms | alert blink → brass+lens glint sweep → rim pulse |
| `searching-v2.webp` | anim B | 243,804 | 512×512 RGBA | 18 | 0 | 4400 ms | rim pulse → reverse brass+lens glint → alert blink |
| `waiting.webp` | anim A | 253,012 | 512×512 RGBA | 21 | 0 | 5000 ms | heavy-lidded slow blink → soft rim pulse → bell glint |
| `waiting-v2.webp` | anim B | 249,528 | 512×512 RGBA | 20 | 0 | 5200 ms | reverse bell glint → soft rim pulse → slow heavy blink |
| `done.webp` | anim A | 245,134 | 512×512 RGBA | 19 | 0 | 4600 ms | **confident wink** (right eye) → badge glint → proud rim pulse |
| `done-v2.webp` | anim B | 246,752 | 512×512 RGBA | 19 | 0 | 4800 ms | proud rim pulse → reverse badge glint → soft both-eye blink |
| `idle-static.webp` | poster | 46,388 | 512×512 RGBA | 1 | — | — | rest frame |
| `working-static.webp` | poster | 40,952 | 512×512 RGBA | 1 | — | — | rest frame |
| `searching-static.webp` | poster | 42,850 | 512×512 RGBA | 1 | — | — | rest frame |
| `waiting-static.webp` | poster | 43,320 | 512×512 RGBA | 1 | — | — | rest frame |
| `done-static.webp` | poster | 43,210 | 512×512 RGBA | 1 | — | — | rest frame |

Animated WebP: `img2webp` lossy **q72** (idle-v2 q94) `-m 6 -lossy -loop 0`, alpha preserved. Static posters: `cwebp -q 75 -alpha_q 100 -m 6`. Exact per-loop command: `work/full/outlaw/<state>/<variant>/img2webp_command.txt` on the machine. Full manifest hashes: `manifest.json`.

## The states (same approved character, same cap, same materials)

- **idle** — approved `obsidian-black.webp` identity with the accepted v2 matte-white-leather upper lids + natural single blink (A). B = a natural quick **double blink** at a different phase (same art).
- **working** — focused; eyes glance down to the right at a small open matte-black laptop with thin antique-brass trim and a faint violet edge glow, held by two tiny black plush paws at bottom right. Gold lightning patch / brass hardware / curb chain / star pendant unchanged.
- **searching** — peering to the viewer's right; holds a small vintage **magnifying glass** with antique-brass rim and handle and a violet-tinted glass lens at lower right. A glass/lens glint sweeps across in the pulse.
- **waiting** — patient/bored heavy-lidded baseline; holds a small **aged-brass hand bell** with a worn wooden handle at bottom left. Slow natural blink, bell glint, softer glow pulse.
- **done** — quietly proud; holds up a small gleaming **antique-gold deputy-star badge** at bottom right with tiny violet/pale-gold sparkles. Variant A is a confident natural **wink** of the viewer-right eye; B is a soft satisfied two-eye blink.

## How the art was made

- **Idle art:** the approved Outlaw still with the already-accepted v2 local matte-leather lid treatment (reused; idle A file is the accepted v2 output). No new generation for idle art.
- **working / searching / waiting / done art:** xAI **Grok Build** native `image_edit` (Grok Imagine), CLI `~/.grok/bin/grok` v1.0.122, model shown in JSON `grok-4.7-build`; the tool itself returned no model id. Each state was one call, same prompt pattern, reference image = the v2 leather-fixed approved Outlaw still composited opaque on near-black (`work/full/refs/outlaw_leather_dark.png`), asking to keep character/framing/cap/material/accessories and add only the state prop + gaze. Outputs: 1024×1024 JPEG on black (`work/full/gen/outlaw_{working,searching,waiting,done}.jpg`), each state 1 call; one earlier probe also used. Exact prompts and JSON logs: `work/full/gen/prompt_outlaw_*.txt`, `out_outlaw_*.json`.
- **Cut-out:** Apple Vision `VNGenerateForegroundInstanceMaskRequest` (`refs/foreground_mask`), alpha = mask, straight colour = raw / alpha (render was on black) → 1024 RGBA masters, `work/full/art/<state>_master.png`. Recomposite error vs raw <0.18 levels.
- **Eyes / lids:** every generated state was conditioned to keep eyes in place; measured eye bounding boxes match approved within 1–3 px. The local v2 leather-lid renderer is applied to every frame, with the rest lid-margin curve **fitted to each artwork's actual dark lid groove** (quadratic fit, residual median <0.6 px) so there is no double lid line. This also replaces the model's slightly different lid shading with the accepted Obsidian matte-leather dome + fine grain.

## How the motion was made — local procedural only

**No AI video, no AI interpolation, no generated frames.** Every delivered frame is derived locally from the single state artwork. Geometry never moves: pixels change only (a) inside the eye regions during blinks/wink, (b) on metal highlights during a glint sweep, (c) on violet rim-glow pixels during a soft pulse.

1. **Blink / wink — v2 lid shutter** (`work/full/anim_core.py`): 1024 render, normal-speed eased closing over ~2–3 frames at 25 fps, closed hold, slower reopen, long rest. Per-state lid geometry; searching's magnifier and every prop stay in front untouched. Waiting rests with lids slightly lower (baseline closure 6–8 %) for a patient heavy-lidded look. Done-A closes only the viewer-right eye (wink); done-B is a soft two-eye blink.
2. **Metal glint sweep** (`work/full/effects.py`): a soft diagonal band (σ46 px) travels across the frame over ~300–400 ms; only gold/brass pixels lighten (warm-gold additive glint, peak +150/255 weight at band centre). The sweep direction is reversed for B. It lights the lightning patch, buckle, studs, curb chain, bell, badge or magnifier rim as it passes.
3. **Magnifier lens glint (searching only):** the same sweep adds a narrow pale-violet reflection streak only on the dark glass inside the magnifier lens (fitted circle centre 746.5,707 r79 px at 1024, bright rim and bright highlights excluded).
4. **Violet rim-glow pulse:** only pixels with electric-violet chromatic excess (≈ the rim glow / violet lens reflections / violet sparkles) are multiplied by up to 1 + amp (amp 0.18–0.28 over a 0.64–0.72 s smooth rise/fall). No bloom halo is added outside existing pixels; alpha is never changed.
5. **Loop rotation:** the circular loop is rotated so the entire rest time is a single leading `rest_hold` frame (e.g. working 2856 ms). This removes a separate trailing rest frame, so there is only one rest image in the file. Still, a small lossy-codec residual difference is measurable between late frames and frame 0 (≈2.7–3.6 MAD levels on the effects loops); it is not visible in the decoded contact sheets at 1× and the rest hold itself is a single frame. q72 keeps the files compact (229–253 KB).

Timelines (source-code): `work/full/outlaw/<state>/<A|B>/timeline.json` — exact durations and per-frame `sL/sR`, pulse amount, glint centre/envelope. Renderer: `work/full/render_outlaw.py` + `loop_engine.py` + `anim_core.py` + `effects.py` (`work/venv/bin/python work/full/render_outlaw.py`). Verification decoder: `work/full/decode_review.py`.

## Verified output (decoded final WebPs, Pillow + webpinfo)

`webpinfo` (all files): canvas **512×512**, animation=1, **alpha=1**, **loop count 0**, RIFF WebP. Pillow decodes RGBA every frame. Full per-frame numbers: `VERIFY.txt`; decoded frames: machine `work/full/verify_outlaw/<name>/fNN.png` (+ `_dark` on `#1d2228`) and sheets.

- **No geometry drift:** on working A, blink frames differ from rest only in the eye region (peak 11k px of 262k at 512 = 4.2 % of canvas, same as accepted v2). Cap, fur silhouette, chain and rim never translate/scale/warp. Glint frames change only metal pixels (peak source MAD ≈0.49 on working, 1–4 % of pixels); rim-pulse frames change only violet pixels (source peak MAD ≈1.2–1.5 levels at amp 0.22–0.28).
- **Natural blink speed:** closing 2 frames / 80 ms to contact, closed hold 80 ms (48 ms for waiting), reopening ~160–240 ms, on the 25 fps grid during motion. Rest dominates (e.g. working A 3336/4800 ms = 69.5 % pure rest; the rest are small brief effects).
- **Alpha:** transparent background preserved every frame; e.g. working: α>0 = 196,297 px constant, α>128 and mean alpha constant to 4 decimals; frame 0 has transparent corners. Poster files 512×512 RGBA.
- **Codec fidelity:** final decoded frames at 1× are visually clean (see sheets); lossy q72 leaves a measurable noise floor on late frames (MAD vs frame 0 ≈2.7–3.6 levels on effects loops; v2 q94 was 1.35 vs master). No banding/blocking visible at 512 in the reviewed frames. If the owner wants maximum fidelity over size, re-encode from `work/full/outlaw/*/frames512` at q85–94 — files would be ~300–450 KB.

## Honest visual assessment

- **Identity/consistency: excellent.** All five states read instantly as the same approved black-plush Obsidian Outlaw: same backwards distressed snapback, same gold lightning patch shape/placement, same brass buckle/studs, curb chain and silver star pendant, same charcoal-black shaggy fur and electric-violet rim outline. The four generated states are strikingly consistent with each other and with approved idle; the stronger neon-violet contour on generated art is within ~8 % of approved's rim energy and reads as the same lighting.
- **Material:** matte ivory-white leather upper lids with subtle fine grain and rolled rim in every state, matching approved v2; glossy eyeballs below are original generated pixels (window reflections intact). Props read clearly: laptop with tiny paws, brass magnifier with violet glass and reflection, brass hand bell with wooden handle, gold deputy star with sparkles.
- **Motion:** natural and alive, mostly still. Blinks read as real blinks (with a cute leather-lid squint moment); done-A's wink is charming and clearly intentional. Glints are deliberately small (clearly visible travelling light on patch/buckle/badge/bell, not flashy). The violet rim pulse is the most noticeable effect: a gentle swell of the outline glow for ~0.7 s, stronger at the B peaks; nothing near strobing. Waiting reads sleeper; searching reads curious; done reads proud; working reads focused. No bouncing, no warping, no drifting, no morphing orbs.
- **Limits/caveats:** (1) The generated state art is a model edit of the approved still, not pixel-identical outside props: fur strands/buckle micro-detail are re-rendered slightly, though eye boxes match within 1–3 px and all materials/layout match (same as accepted idle A vs B). (2) q72 is a compact, good-looking encode, not archival; codec residual at loop boundary on effects loops is measurable though not visibly distracting in the contact sheets. (3) idle A already existed; idle B adds no glint/pulse, only a double blink, by design to stay in the accepted idle's minimal language. (4) Procedural 2.5D lids remain a shutter, not a physical face sim — closed eyes keep the original lower-rim crescent (as accepted v2). (5) Nothing merged; production would need app wiring/asset replacement and docs by owner.

## What was deliberately NOT reproduced from the originals

Originals (`packages/web/public/assets/bots/obsidian/*.webp`, normal-state and 5–7-frame morph loops) were inspected only for state meanings. Not copied: their poses, framing, neon-green slime feet, tiny drifting pupils, broken blank-orb "blinks", melted/morphing props, or low-detail fur. Our set keeps the approved Outlaw identity (no green feet, no googly pin-prick pupils) and every frame is built from static art + local procedural edits, so there is nothing to warp.

## Provenance / machine

/Users/cnie/GitHub/outlaw-anim-preview on cnie-macmini-kun. Scripts/notes: `work/full/` (render_outlaw.py, loop_engine.py, anim_core.py, effects.py, build_masters.py, decode_review.py, package_outlaw.py, geometry_fit.json, gen/*, art/*, outlaw/*, verify_outlaw/*, logs/*). All generation local or through the local Grok CLI; no external upload except GitHub preview publish. No app code touched; nothing merged.
