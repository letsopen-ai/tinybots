## Obsidian Outlaw: extra star removed (correction to the Claude preview)

The small star hanging from the gold chain is gone from all five states, in both loops and the posters, and so is its swing after the hammer hits. The gold chain still ends in its ring, and the star pendant on the silver necklace stays. Art, poses, motion and props are otherwise unchanged.

![Five states on dark](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/posters_on_dark.png)

The end of the chain in all five states (on dark, on light, and with shadows lifted):
![Ring close-up](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/closeups/ring_on_chain_all_states.png)

`working`, where the star used to swing:

| A | B |
|---|---|
| <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/working.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/working-v2.gif" width="260"> |

- This replaces the set from commit `fe2d100b`. Branch `preview/328-obsidian-outlaw-fullbody-claude`, commit `{{COMMIT}}`.
- [15 WebP files](https://github.com/letsopen-ai/tinybots/tree/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/pack), [GIFs of all loops](https://github.com/letsopen-ai/tinybots/tree/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs), [README](https://github.com/letsopen-ai/tinybots/blob/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/README.md)
- Total 3,257,988 bytes. `working` went from 600 and 576 KB to 529 and 511 KB, still above the 350 KB target.
- 219 automated checks on the final files, 0 failed, including a search for the star in every frame.
- No new image generation: the star-free art already existed from the first round.
- Without the swing, the lightning in `working` updates a little less often for about 0.7 s, roughly a second after the last hit (every 80 ms, as it already does at rest).
- **The loops have still not been watched in real-time playback or in a browser**, only as decoded frames.

Preview only: docs-only branch, no app code, no merge.
