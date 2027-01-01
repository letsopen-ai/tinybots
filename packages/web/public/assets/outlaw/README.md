# Outlaw mode cap

The backward snapback that bots wear in the tinybots UI while Outlaw mode is on.

| File          | Size    | Format    |
| ------------- | ------- | --------- |
| `cap.webp`    | 256×205 | RGBA WebP |
| `cap@2x.webp` | 512×410 | RGBA WebP |

## Provenance

- Generated on 2027-01-01 with xAI Grok Build's `image_gen` (Grok Imagine), run
  through `~/.grok/bin/grok`, then matted to transparent alpha locally.
- Original project asset. No third-party source image was used.
- Prompt theme: a backward charcoal snapback with gold piping, a gold snap
  strap, a yellow lightning bolt patch and a violet brim.

## Geometry

The alpha bounds include 4px of padding. The crown's top button sits about 40.03%
across the width; `src/styles/outlaw.css` uses that, and the 256 / 205 aspect
ratio, to centre the cap on a bot's head. Update both if the artwork changes.
