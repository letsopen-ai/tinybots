import json,os,sys; from PIL import Image
RT='/path/to/obsidian-redo/'; D=RT+'normal/'; R=json.load(open(D+'verify.json')); ix={r['file']:r for r in R}
for f in os.listdir(D+'gif'):
    g=Image.open(D+'gif/'+f); assert g.convert('RGB').getpixel((0,0))==(29,34,40) and g.size==(512,512) and 'transparency' not in g.info,f
json.dump(dict(pack='obsidian-normal',issue=349,baseline='packages/web/public/assets/avatars/obsidian-black.webp',ai_image_or_video_models=[],tools=['Blender 5.3.1 Cycles','Python OpenCV/NumPy/Pillow','img2webp','cwebp'],files=[{k:v for k,v in r.items()} for r in R]),open(D+'manifest.json','w'),indent=1)
S=['idle','working','searching','waiting','done']; A=dict(idle=('one natural blink','glances aside, then a double blink'),working=('reads the screen','looks up at you, then back to work'),searching=('scans through a real magnifying lens','squints one eye and peers'),waiting=('watch ticks in real seconds','same watch, different glances, one slow bored blink'),done=('light crosses the medal, blink','wink, then the light'))
rows='\n'.join(f"| `{s}{x}.webp` | {ix[s+x+'.webp']['bytes']:,} | {ix[s+x+'.webp']['frames']} | {str(ix[s+x+'.webp']['ms']/1000)+' s' if 'ms' in ix[s+x+'.webp'] else 'still'} |" for s in S for x in ('','-v2','-static'))
table='| file | bytes | frames | duration |\n|---|---|---|---|\n'+rows
weak='''- **Framing differs from the files the app ships today.** The old originals are full-body figures with green boots. This set uses the avatar's bust framing, like the Outlaw redo, so he appears much larger and the boots, arms and star charm are gone. Please decide on this first.
- The avatar source is only 512 px, so fur detail is limited to what that file has.
- `done`: the medal hangs on its own braided cord, not on the existing one. The existing clasp sits at the bottom edge, with no room below it. Where the new cord meets the fur, a few strands are drawn in; at high zoom they look a little drawn.
- `waiting`: the watch covers his silver clasp and the lower part of the cord. It is also the largest state (about 350-365 KB), because the second hand runs a true 60 s loop.
- `working`: the laptop is a simple rear view, so you do not see keys or typing.
- No fur strands overlap the laptop, watch or medal rims. I tried it and it looked like scratches on the metal.
- The thin red second hand is the only colour in the set.'''
assess='''| state | assessment |
|---|---|
| idle | Strong. Same avatar, matte lids, calm blink. |
| working | Strong and clear at 96 px. The lid emblem is his own half-closed eyes. |
| searching | The best of the set: the lens really magnifies his eye. |
| waiting | Good. Reads as a watch at 96 px, but it is small and low in the corner. |
| done | Good. The check reads at 96 px. It is still a quiet state. |'''
checks=f'''- All 15 files decode as 512x512 with transparency; all 10 loops repeat forever.
- During every loop, pixels outside the eyes and that state's prop area do not change at all, and transparency never changes.
- Loop seam: at most {max(r['seam_px_gt8'] for r in R if 'ms' in r and 'waiting' not in r['file'])} of 262,144 pixels differ by more than 8/255. In `waiting` it is {ix['waiting.webp']['seam_px_gt8']}, mostly the next tick of the second hand.
- Before WebP compression, ears and forehead are pixel-identical to the avatar in every state, and `idle` is identical for 96.40% of the character; only the upper lids differ. Compression then shifts pixels by about 0.6/255 on average.'''
tools='Blender 5.3.1 (Cycles) for the props; Python with OpenCV, NumPy and Pillow for eyes, compositing and checks; `img2webp` / `cwebp` for encoding. **No AI image or video model was used for the final art.**'
open(D+'README.md','w').write(f'''# Obsidian normal-state pack: fresh redo from the official avatar

Docs-only preview for #349. The owner rejected the previous normal set; nothing from it is used here.

The base is the official avatar, `packages/web/public/assets/avatars/obsidian-black.webp`. The character is not regenerated: each state is that render with matte white leather upper lids, plus one prop and eye movement. No cap and no Outlaw hardware.

`<state>.webp` = A, `<state>-v2.webp` = B, `<state>-static.webp` = poster. GIFs in `gif/` are 256-colour previews on #1d2228; judge quality from the WebPs.

![Canonical avatar, new set, old originals](normal_vs_old_originals.png)

| state | A | B |
|---|---|---|
'''+'\n'.join(f'| {s} | {A[s][0]} | {A[s][1]} |' for s in S)+f'''

## Files
{table}

## Tools
{tools}

Scripts are in `scripts/`; paths are replaced with `/path/to`. `animate.py`, `compose.py`, `eyes.py` and `build_v2.py` are shared with the Outlaw redo.

## Checks on the decoded files
{checks}

Details: `VERIFY.txt`, `IDENTITY.txt`, `manifest.json`.

## Self-assessment
{assess}

## What is still imperfect
{weak}
''')
if len(sys.argv)>1:
    h=sys.argv[1]; raw=f'https://raw.githubusercontent.com/letsopen-ai/tinybots/{h}/docs/previews/349-obsidian-redo-normal-claude/'; im=lambda n:f'<img src="{raw}gif/{n}.gif" width="300">'
    open(D+'comment.md','w').write(f'''## Fresh normal Obsidian set, built on the official avatar

This replaces the rejected normal set; nothing from it is used. Claude made it with the same approach as the Outlaw redo in #328. It is a docs-only preview: nothing is merged and no app code or assets changed.

**Decision needed:** the files the app ships today show his full body with green boots. This set uses the avatar's bust framing, so he appears much larger. Is that the framing you want?

![Canonical avatar, new set on dark and light, old originals]({raw}normal_vs_old_originals.png)

At 96 px (canonical avatar first):

![96 px on dark and light]({raw}normal_96px_dark_light.png)

| State | A | B |
|---|---|---|
'''+'\n'.join(f'| **{s}** | {im(s)}<br>{A[s][0]} | {im(s+"-v2")}<br>{A[s][1]} |' for s in S)+f'''

GIFs are 256-colour previews. The [WebP files](https://github.com/letsopen-ai/tinybots/tree/{h}/docs/previews/349-obsidian-redo-normal-claude) are the real quality.

**How it was made**
- The character is not regenerated. Every state is the avatar render with matte white leather upper lids, plus one prop and eye movement.
- No cap, studs, brass, patch or violet glow. Props are steel and charcoal.
- {tools}

**Files**

{table}

**Checked on the decoded files**
{checks}

**Self-assessment**

{assess}

**What is still imperfect**
{chr(10).join(weak.split(chr(10))[1:])}

Branch `preview/349-obsidian-redo-normal-claude`, commit `{h}`.
''')
