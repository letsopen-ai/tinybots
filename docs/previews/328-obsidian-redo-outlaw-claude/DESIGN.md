# Obsidian redo: design

## Why the last set failed, and the rules that follow from it
The rejected set regenerated the character per state and bolted on generic paws holding floating props. Rules here:
1. **Character pixels are never regenerated.** Every state starts from the approved v2 rest render. Only the pixels under a prop, its shadow/glow, and the two eyes change.
2. **No paws.** A prop either continues out of frame (the crop hides the hand) or hangs from hardware he already wears.
3. **Props belong to his wardrobe**: brass, black leather, tan stitching, and the bolt silhouette traced from his own cap patch.
4. **The half-lid deadpan is the identity.** Lids only close from it; they never open wider (tested and dropped: it left remnants at the lid corners).

## Tools
- Props: local Blender 5.3.1 Cycles (`scripts/props.py`), orthographic camera in the art's pixel space, warm key from upper left to match the buckle/star highlights, 2048 supersampled. **No AI image or video model was used.**
- Eyes: `scripts/eyes.py` extends the approved v2 lid renderer (rest and blink match v2 with zero pixel difference) with a movable pupil: circle fitted to the approved pupil, sclera fitted behind it, slight foreshortening towards the rim.
- Composite: `scripts/compose.py`. Motion: `scripts/animate.py` (25 fps grid, held frames merged). Encode: img2webp q94. Check: `verify.py`, `identity.py`, `diag.py`.

## Outlaw states
| state | cue | moves (A) | moves (B) |
|---|---|---|---|
| idle | none | approved file, byte-identical | natural double blink |
| working | open laptop seen from behind, brass bolt on lid, screen light on chin fur | eyes read along lines, one blink, tiny screen-light change | looks up at you, then back to work |
| searching | brass magnifier over one eye with real lens magnification; handle leaves the frame | eyes scan left, down, right, blink | free eye squints while the big one peers |
| waiting | pocket watch on his existing gold chain | true 1 s ticks for 60 s, glances at the watch, 5 blinks | same watch, different glances, one slow bored blink |
| done | brass check medal on his existing silver bail (replaces the star) | light crosses the metal, blink | wink, light crosses the metal, blink |

## Normal states (planned, not started)
Base: canonical `obsidian-black.webp` avatar. It is 512 px only, so work from a 2x upscale for eye edits and composite back so untouched fur stays original. Refit eye ellipses, pupils and lid margins, then reuse the same leather lid and eye engine.
Props: same geometry in `props.py` with a **silver/steel and plain charcoal** material set; no bolt, no brass, no violet light, no studs.
- idle: lids and blink only.
- working: same rear-view laptop, plain lid (small engraved ring or no mark), neutral screen light.
- searching: steel-rimmed magnifier, black handle, same lens code.
- waiting: steel pocket watch hanging from his braided cord's silver clasp. The clasp sits at the very bottom edge, so the watch must hang from a higher point on the cord.
- done: there is no necklace to hang a medal from. First try: a steel check charm on the braided cord. Main risk of the set; if it looks pasted on, report that rather than ship it.
