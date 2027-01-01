# Obsidian — regenerated **normal-state** animation pack (preview, not merged)

Issue: letsopen-ai/tinybots#349 (follow-up to #304 / #328) · Phase 2 deliverable · machine `cnie-macmini-kun`

Full regenerated normal-state pack: **5 states × (A animated `<state>.webp`, B animated `<state>-v2.webp`, static poster `<state>-static.webp`) = 10 loops + 5 posters**, every file 512×512 RGBA WebP, loop 0, transparent background. No cap, no Outlaw hardware/chain/patch, no violet rim glow. Original `packages/web/public/assets/bots/obsidian/*.webp` used only to understand the five states — no old frames, fur, poses or slime feet reused.

Docs-only preview branch **`preview/349-obsidian-normal-full-set`**. Nothing merged; no app code changed.

![Normal Obsidian rest overview](previews/sheets/00_normal_overview_rest.png)

**Old originals vs regenerated rest frames:** `previews/sheets/00_compare_old_vs_new.png` (top row OLD originals, bottom row NEW pack).

Animated GIF previews (384 px, dark `#1d2228`): `previews/gifs/<name>.gif` for all ten. Decoded-frame contact sheets with per-frame duration and measured motion: `previews/sheets/<name>.png`. Reference-quality transparent assets: `pack/normal/`.

## Files

| File | Type | Bytes | Canvas | Encoded frames | Loop | Duration | Motion summary |
|---|---|---:|---|---:|---:|---:|---|
| `idle.webp` | A | 55,938 | 512×512 RGBA | 9 | 0 | 4000 ms | one natural blink (25 fps grid) |
| `idle-v2.webp` | B | 64,266 | 512×512 RGBA | 18 | 0 | 4000 ms | double-blink gesture mix, different phase |
| `working.webp` | A | 47,272 | 512×512 RGBA | 13 | 0 | 4400 ms | blink → silver/laptop glow glint sweep |
| `working-v2.webp` | B | 44,762 | 512×512 RGBA | 12 | 0 | 4400 ms | reverse silver glint → blink |
| `searching.webp` | A | 49,736 | 512×512 RGBA | 12 | 0 | 4200 ms | alert blink → glass/silver glint sweep |
| `searching-v2.webp` | B | 48,570 | 512×512 RGBA | 11 | 0 | 4200 ms | reverse glass/silver glint → blink |
| `waiting.webp` | A | 49,026 | 512×512 RGBA | 14 | 0 | 4600 ms | heavy-lidded slow blink → bell glint |
| `waiting-v2.webp` | B | 47,570 | 512×512 RGBA | 12 | 0 | 4800 ms | reverse bell glint → slow blink |
| `done.webp` | A | 43,360 | 512×512 RGBA | 12 | 0 | 4600 ms | **confident wink** (viewer-right eye) → star glint |
| `done-v2.webp` | B | 46,884 | 512×512 RGBA | 12 | 0 | 4800 ms | reverse star glint → soft both-eye blink |
| `idle-static.webp` | poster | 48,786 | 512×512 RGBA | 1 | — | — | rest frame |
| `working-static.webp` | poster | 33,080 | 512×512 RGBA | 1 | — | — | rest frame |
| `searching-static.webp` | poster | 38,430 | 512×512 RGBA | 1 | — | — | rest frame |
| `waiting-static.webp` | poster | 37,358 | 512×512 RGBA | 1 | — | — | rest frame |
| `done-static.webp` | poster | 37,532 | 512×512 RGBA | 1 | — | — | rest frame |

Animated: `img2webp -loop 0 -lossy -q 72 -m 6`. Static: `cwebp -q 75 -alpha_q 100 -m 6`. Files are much smaller than Outlaw because the normal art is low-saturation charcoal/silver on neutral slate and compresses very well at q72; decoded frames are visually clean (see sheets). Full durations/hashes: `manifest.json`; per-frame numeric log: `VERIFY.txt`.

## Identity & artwork

- **Identity anchor:** the canonical normal Obsidian avatar `packages/web/public/assets/avatars/obsidian-black.webp` — a shaggy charcoal-black plush with two upright ear tufts, enormous glossy porcelain-white eyeballs with large black pupils and heavy upper lids, and a braided black cord with small silver clasp at lower right. Upscaled 4× (premultiplied Lanczos) to a 1024 master; the accepted v2 **matte-white leather upper eyelid** treatment was applied to its eyes (custom fitted geometry) so normal and Outlaw modes share the same Obsidian material. Rest preview: `work/full/refs/normal_idle_leather_dark_preview.png`.
- **New state artworks:** xAI **Grok Build** native `image_edit` (Grok Imagine), CLI `~/.grok/bin/grok` v1.0.122, JSON model field `grok-4.7-build`; one call per state from the opaque dark-slate leather-fixed normal master (`work/full/normal/refs/normal_leather_dark.png`). Prompts asked to keep the exact creature/framing/eyes/leather eyelids/cord and add only the state prop, with **no hat/cap/clothing/metal head hardware/coloured rim glow**. Outputs 1024×1024 JPEG on uniform dark slate (`work/full/normal/gen/normal_{working,searching,waiting,done}.jpg`). Exact prompts/JSON logs: `work/full/normal/gen/prompt_normal_*.txt`, `out_normal_*.json`.
- **State designs (fresh, in normal monochrome + silver palette):**
  - *working* — tiny black plush paws hold a sleek graphite laptop with brushed-silver trim and soft cool-white glow from its screen/keyboard at bottom right.
  - *searching* — a polished-silver magnifying glass with clear glass lens and cool reflections held beside the lower right cheek.
  - *waiting* — a polished silver hand bell with short dark ebony handle upright at bottom left; heavy-lidded patient baseline.
  - *done* — a small gleaming polished-silver four-pointed star trinket held bottom right with tiny bright white/pale-silver sparkle glints. A winks; B soft-blinks.
- **Cut-out:** Apple Vision foreground-instance mask (`refs/foreground_mask`); estimated slate background per image (corner median); straight colour `F = (raw − (1−α)B)/α`; recomposite error vs raw ≈0.011–0.012 levels → RGBA 1024 masters `work/full/normal/art/<state>_master.png`. Idle master stray alpha islands removed.
- **Eye geometry:** per-state fitted eyeball ellipse (visible extents) + quadratic lid margin measured from the dark eyelid groove (`work/full/normal/geometry.json`). The v2 leather-lid shutter is applied to every frame; at rest it replaces the generated glossy upper lids with the accepted matte-leather dome + rolled rim. Preview: `work/full/normal/preview/{working,searching,waiting,done}_leather_dark.png`.

## Motion — local procedural only

**No AI video / no AI-generated animation frames / no morph interpolation.** Every frame derives from the single state artwork; geometry never moves, alpha never changes.

1. **Blinks / wink** — v2 lid shutter, closing ~2 frames / 80 ms, closed hold 80–96 ms, natural reopen, long rest holds; per-state fitted geometry. Working/searching = alert blink; waiting = slower drowsy blink with slightly lower baseline lids; done A = right-eye wink; done B = soft both-eye blink.
2. **Silver/prop glint sweeps** — cool-white diagonal highlight band travelling over only the bright neutral metallic/highlight pixels of the state prop: laptop trim/screen glow (working), glass + silver rim highlights (searching), silver bell (waiting), silver star + sparkles (done). Peak additive strength 120/255 × mask, soft vertical/regional weighting, direction reversed for B. Unlike Outlaw there is no amber/violet accent; tint is cool white (0.90, 0.95, 1.0).
3. **Circular loop rotation** merges tail+lead rest into one leading `rest_hold` frame per loop. Rest dominates (e.g. working 3276/4400 ms first hold + inter-event rest > 85 %; see timeline JSON `work/full/normal/loops/<state>/<variant>/timeline.json`).

Renderer: `work/full/render_normal.py` using `work/full/anim_core.py`, `loop_engine.py`, `effects.py`, `geometry.json`. Verification decoder: `work/full/decode_review.py`. Package: `work/full/package_normal.py`.

## Verified output (decoded final WebPs)

`webpinfo`: all animated = canvas **512×512**, animation=1, **alpha=1**, **loop count 0**. Pillow decodes RGBA frames. Alpha constant across frames (mean alpha ranges shown equal in `VERIFY.txt`; e.g. idle 193,770 α>0 px constantly). All 10 loops decode with expected durations totalling 4000–4800 ms; 11–18 encoded frames (most frames are short motion frames, rest is one long hold).

- **Blinks:** closed domes show no pupils bleeding; reopening restores exact original pupil pixels; caps/fur/laptop/props static. E.g. working MAD vs rest rises 2.01–2.68 on blink frames (5–9k px at 512, eyes only) and returns to ≤0.4.
- **Wink (done A):** only viewer-right eye changes; left eye stays open throughout. Checked visually on decoded frames.
- **Glints:** confined to prop highlight mask; peak MAD ≈0.25–0.42 working/0.29–0.30 searching/0.14–0.30 done; deliberately subtle silver shimmer rather than big flashes.
- **Visual review:** final decoded contact sheets inspected: e.g. working — natural sequence rest → sleepy squint → smooth ivory leather domes closed → reopening; searching — alert blink + chrome magnifier glint; done — clear cute wink then sparkly star glint. Artwork reads as a high-end fluffy charcoal plush with huge googly eyes; no broken eyes, no warped props, no slime feet.

## What was wrong with the originals (deliberately not reproduced)

Decoded the old 15 files and inspected every frame. Not copied or reproduced: tiny pin-prick pupils drifting/cross-eyed; fake "blinks" that turned both eyes into **blank white orbs with no pupils/lids** (`idle` f5, `working` f5, `searching` f3, `waiting` f3, `done` f3); warping laptop/hinge/keys; floating bent magnifying glass; morphing bell/star/pendant silhouettes; neon-green melted slime blob feet; unstable fur silhouette and soft muddy render; static posters not matching animated rest frames; only 5–7 morph keyframes with unnatural jumps. The new pack uses the canonical normal avatar identity, one local procedural animation engine, and static-solid props.

## Honest verdict

I am satisfied with the normal set. Identity/consistency is strong: all five states are unmistakably the same shaggy charcoal Obsidian (two ear tufts, big glossy eyes with matte leather lids, huge black pupils, braided cord + silver clasp) in normal state; palette stays neutral charcoal/ivory/silver; props are solid and clearly readable. Motion is subtle, mostly still, natural-speed; the blinks are genuinely cute and the `done` wink is a highlight. Caveats: (1) q72 files are unusually small (33–64 KB) yet decoded sheets look clean; if owner wants larger archival encodes, re-encode from `work/full/normal/loops/*/frames512` at q85–94. (2) All four generated state arts are model edits of the same master; the working/searching/waiting/done head width/eye gaze shifted slightly from idle (working eyes are ~8 % smaller/higher; everyone shares the same charming deadpan side-eye), while the idle is the original avatar. They still read as one character. (3) Normal glints are very restrained (some users may only notice blinks; that is intentional to preserve the calm, mostly-still brief). (4) Nothing merged; no app wiring/asset replacement performed.

## Provenance

/Users/cnie/GitHub/outlaw-anim-preview on cnie-macmini-kun. `work/full/normal/` (gen prompts/JSON/raw jpgs, masks, art masters, geometry.json, previews, loops, logs); `deliver/obsidian-normal-full-set/`. Docs branch preview/349-obsidian-normal-full-set. Original assets decoded read-only for design comparison: `work/full/orig_decoded/`.
