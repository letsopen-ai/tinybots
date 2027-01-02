# Grok `image_edit` prompts

One `.txt` per prompt, exactly as sent as the `image_edit` prompt argument. `scripts/gen.sh` wraps it in a short instruction that asks the CLI to call `image_edit` once. `working01` and `waiting03` were each sent twice because the first call failed with an x.ai network error.

| call | finished (local time) | result | image size | CLI-reported cost (USD) | status |
|---|---|---|---|---|---|
| [idle02](idle02.txt) | 2027-01-02T14:56:52 | 1 JPEG | 1024x1024 | 0.110124 | not selected; input for idle03 |
| [idle01](idle01.txt) | 2027-01-02T14:56:57 | 1 JPEG | 912x1136 | 0.114048 | not selected |
| [idle03](idle03.txt) | 2027-01-02T14:58:02 | 1 JPEG | 1024x1024 | 0.080276 | SELECTED for idle (charm then shrunk locally) |
| [idle04](idle04.txt) | 2027-01-02T14:58:02 | 1 JPEG | 1024x1024 | 0.082042 | not selected |
| [idle05](idle05.txt) | 2027-01-02T14:59:07 | 1 JPEG | 1024x1024 | 0.081074 | not selected (edit of idle03) |
| [working01](working01.txt) | 2027-01-02T15:06:55 | failed, no image | - | 0.114526 | rerun with the same prompt |
| [waiting02](waiting02.txt) | 2027-01-02T15:06:56 | 1 JPEG | 1024x1024 | 0.082728 | not selected |
| [working03](working03.txt) | 2027-01-02T15:06:57 | 1 JPEG | 1024x1024 | 0.084968 | not selected |
| [done03](done03.txt) | 2027-01-02T15:07:00 | 1 JPEG | 1024x1024 | 0.082122 | not selected |
| [waiting01](waiting01.txt) | 2027-01-02T15:07:03 | 1 JPEG | 1024x1024 | 0.083642 | not selected |
| [searching01](searching01.txt) | 2027-01-02T15:07:04 | 1 JPEG | 1024x1024 | 0.083966 | not selected |
| [searching02](searching02.txt) | 2027-01-02T15:07:05 | 1 JPEG | 1024x1024 | 0.084358 | not selected |
| [done02](done02.txt) | 2027-01-02T15:07:09 | 1 JPEG | 1024x1024 | 0.086214 | not selected |
| [done01](done01.txt) | 2027-01-02T15:07:12 | 1 JPEG | 1024x1024 | 0.084404 | not selected |
| [working02](working02.txt) | 2027-01-02T15:07:12 | 1 JPEG | 1024x1024 | 0.086558 | not selected |
| [waiting03](waiting03.txt) | 2027-01-02T15:08:28 | failed, no image | - | 0.084700 | rerun with the same prompt |
| [working04](working04.txt) | 2027-01-02T15:08:39 | 1 JPEG | 1024x1024 | 0.085778 | SELECTED for working |
| [searching03](searching03.txt) | 2027-01-02T15:08:40 | 1 JPEG | 1024x1024 | 0.084166 | SELECTED for searching |
| [done04](done04.txt) | 2027-01-02T15:08:42 | 1 JPEG | 1024x1024 | 0.085712 | SELECTED for done |
| [working05](working05.txt) | 2027-01-02T15:08:55 | 1 JPEG | 1024x1024 | 0.114768 | not selected |
| [working01](working01.txt) | 2027-01-02T15:08:58 | 1 JPEG | 1024x1024 | 0.115058 | not selected |
| [waiting03](waiting03.txt) | 2027-01-02T15:10:13 | 1 JPEG | 1024x1024 | 0.086286 | SELECTED for waiting |

Total: 22 calls, 20 images, $1.997518.
