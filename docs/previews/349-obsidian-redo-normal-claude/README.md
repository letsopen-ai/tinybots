# Obsidian normal-state pack: fresh redo from the official avatar

Docs-only preview for #349. The owner rejected the previous normal set; nothing from it is used here.

The base is the official avatar, `packages/web/public/assets/avatars/obsidian-black.webp`. The character is not regenerated: each state is that render with matte white leather upper lids, plus one prop and eye movement. No cap and no Outlaw hardware.

`<state>.webp` = A, `<state>-v2.webp` = B, `<state>-static.webp` = poster. GIFs in `gif/` are 256-colour previews on #1d2228; judge quality from the WebPs.

![Canonical avatar, new set, old originals](normal_vs_old_originals.png)

| state | A | B |
|---|---|---|
| idle | one natural blink | glances aside, then a double blink |
| working | reads the screen | looks up at you, then back to work |
| searching | scans through a real magnifying lens | squints one eye and peers |
| waiting | watch ticks in real seconds | same watch, different glances, one slow bored blink |
| done | light crosses the medal, blink | wink, then the light |

## Files
| file | bytes | frames | duration |
|---|---|---|---|
| `idle.webp` | 135,682 | 10 | 4.4 s |
| `idle-v2.webp` | 177,448 | 23 | 6.0 s |
| `idle-static.webp` | 107,908 | 1 | still |
| `working.webp` | 191,938 | 31 | 6.0 s |
| `working-v2.webp` | 202,030 | 31 | 6.4 s |
| `working-static.webp` | 101,400 | 1 | still |
| `searching.webp` | 176,858 | 20 | 6.0 s |
| `searching-v2.webp` | 178,620 | 22 | 6.4 s |
| `searching-static.webp` | 109,844 | 1 | still |
| `waiting.webp` | 349,734 | 125 | 60.0 s |
| `waiting-v2.webp` | 363,344 | 132 | 60.0 s |
| `waiting-static.webp` | 108,772 | 1 | still |
| `done.webp` | 156,490 | 21 | 5.0 s |
| `done-v2.webp` | 168,500 | 30 | 5.6 s |
| `done-static.webp` | 107,848 | 1 | still |

## Tools
Blender 5.3.1 (Cycles) for the props; Python with OpenCV, NumPy and Pillow for eyes, compositing and checks; `img2webp` / `cwebp` for encoding. **No AI image or video model was used for the final art.**

Scripts are in `scripts/`; paths are replaced with `/path/to`. `animate.py`, `compose.py`, `eyes.py` and `build_v2.py` are shared with the Outlaw redo.

## Checks on the decoded files
- All 15 files decode as 512x512 with transparency; all 10 loops repeat forever.
- During every loop, pixels outside the eyes and that state's prop area do not change at all, and transparency never changes.
- Loop seam: at most 30 of 262,144 pixels differ by more than 8/255. In `waiting` it is 280, mostly the next tick of the second hand.
- Before WebP compression, ears and forehead are pixel-identical to the avatar in every state, and `idle` is identical for 96.40% of the character; only the upper lids differ. Compression then shifts pixels by about 0.6/255 on average.

Details: `VERIFY.txt`, `IDENTITY.txt`, `manifest.json`.

## Self-assessment
| state | assessment |
|---|---|
| idle | Strong. Same avatar, matte lids, calm blink. |
| working | Strong and clear at 96 px. The lid emblem is his own half-closed eyes. |
| searching | The best of the set: the lens really magnifies his eye. |
| waiting | Good. Reads as a watch at 96 px, but it is small and low in the corner. |
| done | Good. The check reads at 96 px. It is still a quiet state. |

## What is still imperfect
- **Framing differs from the files the app ships today.** The old originals are full-body figures with green boots. This set uses the avatar's bust framing, like the Outlaw redo, so he appears much larger and the boots, arms and star charm are gone. Please decide on this first.
- The avatar source is only 512 px, so fur detail is limited to what that file has.
- `done`: the medal hangs on its own braided cord, not on the existing one. The existing clasp sits at the bottom edge, with no room below it. Where the new cord meets the fur, a few strands are drawn in; at high zoom they look a little drawn.
- `waiting`: the watch covers his silver clasp and the lower part of the cord. It is also the largest state (about 350-365 KB), because the second hand runs a true 60 s loop.
- `working`: the laptop is a simple rear view, so you do not see keys or typing.
- No fur strands overlap the laptop, watch or medal rims. I tried it and it looked like scratches on the metal.
- The thin red second hand is the only colour in the set.
