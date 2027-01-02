# Obsidian Outlaw pack: fresh redo from the approved idle v2

Docs-only preview for #328. The owner rejected the previous full set. Nothing from it is used here: this is a new set built by Claude directly on the approved idle v2.

- **Idle A is the approved file, byte for byte** (`208c8cfe…f3ea`).
- **The character was not regenerated.** Each state is the approved v2 render plus one prop and eye movement. Ears are untouched in every state; the cap is untouched except where the magnifier rim overlaps its lower edge.
- **No AI image or video model was used.** Props are modelled and path-traced in Blender 5.3.1 (Cycles); everything else is Python (OpenCV/NumPy/Pillow).
- `<state>.webp` = A, `<state>-v2.webp` = B, `<state>-static.webp` = poster. All 512x512 RGBA, loop 0.
- GIFs in `gif/` are 256-colour previews on #1d2228. Judge quality from the WebPs.

| state | A | B |
|---|---|---|
| idle | approved blink, 4 s | double blink, 5.2 s |
| working | reads the screen, 6 s | looks up at you, 6.4 s |
| searching | scans through a magnifier, 6 s | squints and peers, 6.4 s |
| waiting | watch ticks in real seconds, 60 s | same, different glances, 60 s |
| done | light crosses a check medal, 5 s | wink, 5.6 s |

## What is weaker
- `done` is the quietest state. At about 96 px the medal still shows, but the pose is close to idle.
- The laptop hides the star pendant, and the medal replaces it. The watch replaces the lower end of the gold chain and its silver ring.
- The laptop is a plain rear view with a flat lid; it is the least characterful prop.
- `waiting` is the largest (about 290-300 KB) because the second hand ticks for a true 60 s loop.
- No fur strands overlap the props; they sit on the fur with contact shadows, like the original star pendant.
- After the light sweep, `done` returns to rest with small compression differences (at most 19/255 on about 230 medal pixels).

Numbers: `VERIFY.txt`, `IDENTITY.txt`, `manifest.json`.
