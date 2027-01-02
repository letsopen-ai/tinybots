# Grok image_edit calls, apricot-orange Stage 1

14 calls, 14 images, CLI-reported total $1.31, model `grok-4.7-build`, no failed calls. `<name>.txt` is the verbatim image prompt, `<name>.wrapper.txt` the exact CLI prompt. Log: `logs/generations.jsonl`.

| call | input | finished | s | result | USD | verdict |
|---|---|---|---|---|---|---|
| idle01 | bust on dark 1024 | 19:53:52 | n/a | 1024x1024 jpg | 0.086 | Rejected: identity right, but head/cap too small on a bulky body |
| idle02 | bust on dark 1024 | 19:53:52 | n/a | 1024x1024 jpg | 0.087 | Rejected: the cap is missing |
| idle03 | idle01 + bust on dark 1024 | 19:55:04 | 52 | 1024x1024 jpg | 0.082 | Rejected: head ratio better, fur flatter and shorter, body tube-like |
| idle04 | bust on dark 1024 | 19:55:02 | 50 | 1024x1024 jpg | 0.085 | **SELECTED idle**: bust head ratio, full cap hardware, lids, gaze, mouth, folder, gold rim |
| working01 | idle_rgb (from idle04) | 19:57:26 | 41 | 1024x1024 jpg | 0.113 | **SELECTED working**: hammer flat on anvil, arm free of the body, looks at the work |
| working02 | idle_rgb (from idle04) | 19:57:31 | 46 | 1024x1024 jpg | 0.092 | Rejected: arm short and close to the body, upright; ALTERNATE |
| searching01 | idle_rgb (from idle04) | 19:57:21 | 36 | 1024x1024 jpg | 0.094 | **SELECTED searching**: lantern fully clear of the body |
| searching02 | idle_rgb (from idle04) | 19:57:25 | 40 | 1024x1024 jpg | 0.084 | Rejected: large lantern over arm and body edge |
| searching03 | idle_rgb (from idle04) | 19:58:42 | 42 | 1024x1024 jpg | 0.089 | Rejected: best lean, but lantern meets arm and body edge |
| waiting01 | idle_rgb (from idle04) | 19:57:29 | 44 | 1024x1024 jpg | 0.086 | Rejected: stands straight, hourglass in front of the fur |
| waiting02 | idle_rgb (from idle04) | 19:57:31 | 46 | 1024x1024 jpg | 0.118 | Rejected: hourglass itself tilted and over the body |
| waiting03 | idle_rgb (from idle04) | 19:58:39 | 39 | 1024x1024 jpg | 0.117 | **SELECTED waiting**: upright hourglass beside the body, head tilt |
| done01 | idle_rgb (from idle04) | 19:57:27 | 42 | 1024x1024 jpg | 0.088 | **SELECTED done**: clean fist without baked arcs |
| done02 | idle_rgb (from idle04) | 19:57:31 | 46 | 1024x1024 jpg | 0.083 | Rejected as master: baked arcs. Keep as LOOK REFERENCE for procedural electricity |

- idle01/idle02: a logging bug in my copied gen.sh lost the duration and the true finish time. The images were recovered from the same Grok sessions, not regenerated; the finish time shown is when they were logged.
- The state calls used `gen/idle_rgb_input.png`, a copy of idle_rgb taken before the last cap-edge matte fixes (differences are limited to edge pixels).
