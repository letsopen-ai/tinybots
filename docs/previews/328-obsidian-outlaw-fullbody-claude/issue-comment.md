## Obsidian Outlaw: full-body set redone with Claude (preview for alignment)

**Preview only.** Docs-only branch: no app code, no production asset swap, no merge. I am stopping here for owner alignment.

- Branch: `preview/328-obsidian-outlaw-fullbody-claude`, commit `{{COMMIT}}`
- [All files](https://github.com/letsopen-ai/tinybots/tree/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude) and [README with full details](https://github.com/letsopen-ai/tinybots/blob/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/README.md)

![Five states on dark](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/posters_on_dark.png)

### Your corrections

| you said | now |
|---|---|
| The metal chain has nothing hanging from it | A small silver star hangs from its ring in every state and swings after a hammer hit |
| No tail | Removed in every state |
| No mouth in the last image | Removed; only fur below the eyes, in all five states |
| Lightning and fire must not freeze | Drawn by code, they flicker and tremble all the time, also at rest. The hourglass sand falls too |
| A raised hammer that never strikes looks odd | The hammer rests on the anvil, lifts, strikes, throws sparks and recoils |

The art itself is also new: regenerated from the approved bust with prompts written by Claude. The approved bust is unchanged.

### Loops

| state | A | B |
|---|---|---|
| idle | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/idle.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/idle-v2.gif" width="260"> |
| working | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/working.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/working-v2.gif" width="260"> |
| searching | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/searching.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/searching-v2.gif" width="260"> |
| waiting | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/waiting.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/waiting-v2.gif" width="260"> |
| done | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/done.gif" width="260"> | <img src="https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/gifs/done-v2.gif" width="260"> |

These GIFs are small previews with reduced colours. The deliverables are the transparent WebPs in [`pack/`](https://github.com/letsopen-ai/tinybots/tree/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/pack).

### Details

Strike, loop A above and loop B below:
![Strike phases](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/working_strike_phases.png)

`done` face, also with shadows lifted to show there is no mouth:
![Done face](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/closeups/done_face_no_mouth.png)

Approved bust next to the new idle:
![Approved bust and new idle](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/approved_bust_vs_fullbody.png)

At 96 and 64 px:
![Small sizes](https://raw.githubusercontent.com/letsopen-ai/tinybots/preview/328-obsidian-outlaw-fullbody-claude/docs/previews/328-obsidian-outlaw-fullbody-claude/previews/small_size_check_96_64.png)

### Files

| file | bytes | length |
|---|---:|---:|
| `idle.webp` | 46,260 | 4.40 s |
| `idle-v2.webp` | 52,022 | 5.20 s |
| `idle-static.webp` | 48,666 | still |
| `working.webp` | 600,116 | 5.20 s |
| `working-v2.webp` | 576,440 | 5.40 s |
| `working-static.webp` | 53,724 | still |
| `searching.webp` | 390,790 | 5.40 s |
| `searching-v2.webp` | 444,420 | 5.60 s |
| `searching-static.webp` | 53,762 | still |
| `waiting.webp` | 111,712 | 5.48 s |
| `waiting-v2.webp` | 125,166 | 5.68 s |
| `waiting-static.webp` | 46,426 | still |
| `done.webp` | 373,654 | 5.20 s |
| `done-v2.webp` | 420,458 | 5.40 s |
| `done-static.webp` | 52,330 | still |

Total 3,395,946 bytes: ten loops 3,141,038, five posters 254,908.

### How it was made

Claude Opus 5.6 (Claude Code) wrote the prompts and all animation, encoding and checking code. The source stills came from Grok Build CLI 1.0.122 `image_edit` (model logged as `grok-4.7-build`): 22 calls, 20 images, $2.00. Cut-outs use macOS Vision; motion is local Python; WebP encoding uses `img2webp`/`cwebp` 1.6.0 and a small custom writer. No AI video, no morphing between AI images, no other agents.

### Checks

174 automated checks on the final files, 0 failed: format, timing, transparency, posters matching the loops, effects changing on every stored frame, and no drift or new shapes outside the moving areas. For `working`, the drift checks cover only the frames where the body is at rest. That the posters have no tail or mouth was judged by eye.

### What to know before deciding

- **The loops have not been watched in real-time playback or in a browser**, only as decoded frames. The loop point of `working` deserves a look: its fur texture changes slightly there.
- `working` is heavy (600 and 576 KB, against a 350 KB target), and its fur gets softer while the body moves.
- On light backgrounds the lightning loses some contrast.
- At 96 px and below, the chain star and the falling sand are tiny.
- This is new art, so it is very close to the bust but not identical: the fur is a little finer and the toes are smooth nubs.

**For you to decide:** does this art and motion match what you want, and is the size of `working` acceptable?
