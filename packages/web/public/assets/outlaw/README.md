# Outlaw mode character art

Each bot theme has a matching complete Outlaw variant of its plush portrait:
the same character wearing a badass distressed-leather snapback backwards, with
antique brass hardware, studs, a chunky curb chain, a gold lightning-bolt patch,
and a subtle scorch rim glow in the character's own accent colour.

| File                   | Theme         | Dimensions | Format    |
| ---------------------- | ------------- | ---------- | --------- |
| `apricot-orange.webp`  | Apricot       | 512 × 512  | RGBA WebP |
| `blossom-pink.webp`    | Blossom       | 512 × 512  | RGBA WebP |
| `citron-lime.webp`     | Citron        | 512 × 512  | RGBA WebP |
| `emerald-green.webp`   | Mint Deep     | 512 × 512  | RGBA WebP |
| `honey-gold.webp`      | Honey         | 512 × 512  | RGBA WebP |
| `obsidian-black.webp`  | Obsidian      | 512 × 512  | RGBA WebP |

## Provenance

- Generated on 2027-01-01 with xAI Grok Build's native `image_edit` tool (Grok
  Imagine), run through `~/.grok/bin/grok`, using each original plush portrait
  in `public/assets/avatars/` as the reference image.
- Prompts kept the exact character, pose, accessories, lighting and style from
  the reference while adding a naturally fitted backwards black leather snapback
  with aged brass buckle and eyelets, rivets, a short curb chain, a bold gold
  lightning-bolt patch and a theme-coloured rim glow. The Obsidian prompt asked
  for stronger old-gold hardware and electric-violet rim light so the cap reads
  against black fur.
- The opaque black render background was removed locally with Apple's Vision
  foreground-instance mask, edges were un-premultiplied from black and each
  portrait was resampled to the original avatars' 512 × 512 RGBA WebP format.
- Original project artwork. No third-party character or source image was used.
