# Obsidian Outlaw idle preview — v2 (procedural leather-eyelid blink)

Issue: letsopen-ai/tinybots#328 · machine: cnie-macmini-kun · mockup only, no app code touched, nothing merged.

## TL;DR

The previous v1 render (Grok Imagine video → keyed/extracted frames → img2webp) was **rejected after inspection**:
it is not a subtle blink — the AI video morphs/rolls the eyes into huge defocused white orbs, travels the whole
frame, and is slow (2.42 s of continuous morph after a 7.25 s hold). It is archived untouched in
`work/legacy_v1_rejected/` (old `out/*`), with decode sheets in `work/verify/sheets/`.

v2 is built **locally and procedurally from the approved still** — no new AI/video generation, no raw video frames:
matte white **leather** upper eyelids with a very subtle fine grain, glossy eyeballs below left as-is, and one natural,
quick eased blink per 4.0 s loop. Everything else (cap, fur, chain, body, rim light) is pixel-identical to the
approved still in every frame.

## Final files (on cnie-macmini-kun)

Base dir: `/Users/cnie/GitHub/outlaw-anim-preview`

| file | bytes | what |
|---|---:|---|
| `out/obsidian-outlaw-idle.webp` | 117,568 | animated WebP, RGBA transparent, 512×512, reference quality (q94) |
| `out/obsidian-outlaw-idle.gif` | 1,845,443 | animated GIF, opaque on dark `#1d2228`, 512×512, 256-colour adaptive palette |
| `out/obsidian-outlaw-idle-poster.png` | 379,139 | rest state, RGBA 512×512 (the edited-leather frame 0) |
| `review/v2/01_before_after_eyelid_material.png` | — | BEFORE/AFTER both-eye close-up (approved porcelain vs white leather lids) |
| `review/v2/02_macro_left_eyelid_before_after.png` | — | tighter left-eye macro (3×) for grain/material |
| `review/v2/03_blink_timeline_decoded_webp.png` | — | actual final timeline decoded from delivered WebP |
| `review/v2/04_encoding_check_master_webp_gif.png` | — | rest + closed: master vs decoded WebP vs decoded GIF |
| `review/v2/05_final_closed_frame_closeup.png` | — | closed-hold close-up (paired leather lids at contact seam) |
| `review/v2/06_final_rest_frame_1024_on_dark.png` | — | full final rest frame at 1024 on dark |

SHA-256:
- webp `208c8cfeb3cc36305fa8b5f5f3e776cd8ed885cae7639d556c4f3bafa4eaf3ea`
- gif  `b72d9c25a6433de351cfafb5b0383d4379a544f52a30d981f2afe1fe7b709fbb`
- poster `18b97b3f8982b97f7f141eba92b494d7c6449f7bd3dba023d97647a5c1b76127`

## How v2 is produced (exactly what is AI vs local)

- **Source art:** `refs/obsidian-approved-1024.png` RGBA (approved still, 1024²). No model is called for v2.
  Grok Imagine is not used anywhere in v2; that was v1 only.
- **Eyelid material edit (local, Python/OpenCV/NumPy):**
  - Eye silhouette: rotated-ellipse fits per eye; lid underside: quadratic curves fitted to the dark lid-margin
    groove of the approved art.
  - Upper lid region above that margin is re-rendered as a **matte white leather dome**: radial diffuse
    falloff fitted to the non-specular shading of the original lid, a soft directional term, and a rounded-rim
    shading multiplier. Colour is warm ivory-white (`tint [1.009, 1.000, 0.984]`), luminance peak ≈235/255
    (no clipped porcelain speculars).
  - **Leather grain:** deterministic procedural luminance texture (seed 32801): fine Gaussian micro-grain
    σ0.62 px (2.15 levels) + band-pass pebble grain σ1.35/3.4 px (1.25 levels) + very light σ9 px mottling
    (0.40 levels), plus small warm/cool chroma variation. Deliberately fine and shallow, no creases.
  - **Untouched:** every pixel below the lid margin (glossy sclera, highlights, pupils) is the original
    approved art. Fur/cap/chain/rim are never modified. Alpha is the original alpha.
- **Blink (procedural 2.5D lid shutter, local):**
  - One closure parameter `s ∈ [0,1]` per frame drives the leather lid's lower margin downward over the fixed
    glossy eyeball: `margin(s) = (1−0.75s)·rest_margin + 0.75s·ellipse_bottom`, column-wise. At `s=1` the lid
    meets the lower rim at a soft curved contact seam (~75% of the way down the ellipse); the remaining lower
    crescent is the original lower eye rim.
  - Newly revealed lid area uses the **same static leather texture** every frame (so material is consistent);
    a soft rolled-margin shading travels with the margin and casts a subtle contact shadow on the glossy ball
    only while it moves. At rest (`s=0`) the original eyeball below the margin is pixel-identical.
  - Frames rendered at 1024² RGBA, then premultiplied-area-downsampled to 512² RGBA (`cv2.INTER_AREA`).
- **Encoding (local):**
  - WebP: `img2webp` 1.6.0, per-frame durations, lossy q94, method 6, alpha preserved, loop 0. Full command in
    `work/v2/img2webp_command.txt`.
  - GIF: Pillow quantize per frame, adaptive median-cut 256 colours, opaque composite on `#1d2228`, optimize,
    disposal 2, per-frame durations, loop 0.
- **Scripts:** `work/v2/build_v2.py` (material + blink renderer), `render_frames.py` (timeline + 512 downsample),
  `finalize_v2.py` (final encodes), `verify_v2.py` (decode/verify), `make_review_assets.py` (review sheets).
  Run with `work/venv/bin/python` (Pillow 13, NumPy 2.6, OpenCV 5.1). No app code or approved asset modified.

## Timeline — 25 fps during motion, held rest frames (4,000 ms loop)

| # | phase | s (normalised closure) | duration |
|---:|---|---:|---:|
| 0 | rest (matte leather lids, glossy eyes visible) | 0.00 | 1320 ms |
| 1 | closing (fast) | 0.50 | 40 ms |
| 2 | closing | 0.90 | 40 ms |
| 3 | **fully closed** hold | 1.00 | 80 ms (two 40 ms frames merged by both encoders) |
| 4 | opening (slower, eased) | 0.86 | 40 ms |
| 5 | opening | 0.62 | 40 ms |
| 6 | opening | 0.36 | 40 ms |
| 7 | opening | 0.15 | 40 ms |
| 8 | opening (settle) | 0.04 | 40 ms |
| 9 | rest again | 0.00 | 2320 ms |

- Rest = **3640 / 4000 ms = 91.0 %** of the loop; blink from first movement to back at rest = **360 ms**
  (closing to contact ≈80 ms, closed ≈80 ms, reopening ≈200 ms). One blink every 4 s.
- Only the two eye regions move. Everything else is identical across frames.

## Verified output (decoded, not just headers)

WebP (`webpinfo` + Pillow):
- 117,568 bytes, RIFF/WebP, canvas **512×512**, animation=1, alpha=1, **loop count 0** (infinite).
- **10 encoded frames** (11 timeline entries; identical adjacent closed frames merged), durations
  `[1320, 40, 40, 80, 40, 40, 40, 40, 40, 2320]` ms, **sum 4000 ms**.
- RGBA every frame; alpha coverage constant: 195,815 px alpha>0, 190,863 px alpha>128, mean alpha 0.7271;
  frame 0 has 66,329 fully transparent and 184,940 fully opaque pixels (transparent background preserved).
- Decoded on dark `#1d2228`, vs rest frame 0: mean abs diff (0-255) rises 0 → 2.54 → 3.19 → peak 3.26 at closed,
  then 3.18 → 2.98 → 1.94 → 0.95 → 0.35 → 0.08 on return. Changed pixels (>8 levels) peak at **10,490 px
  (4.0 % of canvas)**, all inside the eye bounding box `[138,245]–[374,311]` at 512². Rest frames are
  bit-identical to each other in the GIF; in lossy WebP the tail rest frame differs from frame 0 only by codec
  residual (MAD 0.08, 12 px >8).
- WebP fidelity vs procedural 512 master (on dark): MAD 1.35 levels rest / 1.36 closed; lid fine-grain
  high-pass std 2.14/2.17 vs source 2.13/2.25 (grain survives).

GIF (Pillow decode):
- 1,845,443 bytes, GIF89a, 512×512, 10 frames, loop 0, opaque (no transparent index, background baked `#1d2228`).
- Durations decoded `[1320, 40, 40, 80, 40, 40, 40, 40, 40, 2320]` ms, **sum 4000 ms**.
- 256-colour adaptive median-cut palette per frame, Floyd–Steinberg requested. Rest tail == rest lead exactly.
- MAD vs master ≈1.7–2.4 levels. GIF is 256-colour: at high zoom slight smooth-gradient banding/posterisation
  is visible on the glossy eyeballs and closed domes compared with WebP; at native 512 it reads cleanly and
  retains the matte-leather vs glossy-eyeball distinction. WebP is the reference-quality preview.

## Honest visual assessment

- **Eyelids:** before, both upper lids were glossy porcelain with hard rectangular mirror highlights. After,
  they read as soft matte ivory-white leather with a fine, shallow pebbled grain and a darker rolled lower rim;
  the porcelain gloss is gone. Grain is subtle at 1× and visible in close-up. The white tint is slightly warmer
  than the cool glossy sclera, which helps the materials read as different.
- **Eyeballs:** at rest the glossy sclera, window highlights, pupils and catch-lights are untouched original art.
  During motion they stay fixed in place; only the lid edge occludes them.
- **Blink:** one natural blink per 4 s; fast close (~80 ms to contact), brief closed hold (~80 ms), slower eased
  reopen (~200 ms), long still rest. No continuous bounce, drift, zoom, wobble or generated morph. Identity, cap,
  chain, fur are frozen exactly as approved. Closed hold shows two paired matte-leather domes with a gentle
  curved contact seam, which reads clearly as shut eyes rather than blank orbs.
- **Limits / notes:** this is a 2.5D procedural eyelid shutter, not a full physical face simulation; there is
  deliberately no breathing/head tilt/chain sway/glint (owner asked for mostly still, occasional slight natural
  micro-movement). Closed hold keeps the original lower eye rim crescent beneath the lid; it is smooth ivory and
  lighter than the leather but reads as the lower rim. GIF shows mild 256-colour banding at high zoom.
- **Not done (intentionally):** approved still `packages/web/public/assets/outlaw/obsidian-black.webp` and app
  code were not modified; if this becomes the production variant, the same leather-lid source fix needs applying
  to the approved still/README at that time. Nothing merged.

## v1 (rejected) details for the record

- `raw/magpie-A/B/C.mp4`: Grok Imagine video (`grok/grok-imagine-video-1.5` via local magpie bridge; direct
  `grok` native `image_to_video`/`reference_to_video` had failed under ZDR). Frames extracted to
  `work/frames-*-all`, green-screen keyed to `work/final-frames`, encoded `img2webp -lossy -q50`.
- Old `out/obsidian-outlaw-idle.webp`: 659,018 B, 512×512 RGBA, 20 frames, loop 0, durations
  `[7250,140,130,140,150,140,120,130,260,240,110,110,110,100,100,90,90,80,80,100]` = 9670 ms.
  Old GIF 3,267,441 B, 20 frames, opaque dark, same durations. Old poster 351,126 B.
- Decoded v1: only frame 0 was at rest. Frame 1 already differed globally (MAD 4.4; 57k px >8); motion grew to
  MAD 18.4 peak around frame 8 and never returned to the start (frame 19 still MAD 2.85, eyes enlarged). The
  "blink" stretched over 2.42 s of every frame changing and visibly morphed the eyes into bulging, pupil-less
  white orbs, then back to a different-looking face. Not subtle, identity/eyeballs not stable → rejected.
