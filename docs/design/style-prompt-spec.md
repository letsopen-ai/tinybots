# tinybots 角色与液态铬整体风格 Prompt 规范（v1 · 溯源定稿版）

> **来源溯源（已找回最早原始生成记录）**：
> - **角色与液态铬图标诞生会话**：`agy:85d1e7cd-1e79-4e25-aba5-fee3ffcb3f56`（`Tinybot Cartoon Logo Design`，2026-12-20）
>   - `LINE 78`（`Cash App Radical Gen F / G / H / I`）：确立了 **Cash App × BUCK-era Twitter 营销视觉**、超大头极短腿长毛怪比例、瓷白凸面卡通大眼 + 极简小坏笑、液态铬道具对撞审美。
>   - `LINE 104`（`Colorful F/G Family Gen`）：确立了 5 色兄弟家族（emerald / obsidian / citron / apricot / honey），并明确给 **citron 配耳机**、**apricot 配圆角铬银文件夹**。
>   - `LINE 104`（`Liquid Chrome Icons Light / Dark Gen`）：确立了 `packages/web/public/assets/icons/` 的膨胀圆润液态铬材质标准。
>   - `LINE 154 / 190`（`Hero F 5-Pose`、`Honey Gold Avatar`）：确立了 5 大 UI 情景语言和蜂蜜黄低架黑墨镜肖像。
>   - `LINE 183`（`Color Icon Grid Gen`）：**顺藤摸瓜查清的历史 bug 根因**——当时 2×2 头像提示词里误把 `apricot` 写成了 `headphones on its head`，导致旧版暖杏头像戴错了青柠的耳机。
> - **图标工程补记**：`bot-home-icon-magpie/design-review/bot-home-icon/README.md`（2026-12-22）：确立了 `codex/gpt-image-2` 原生透明输出、light/dark 液态铬亮度基准（light mean ~147 / dark gunmetal ~118）及 premultiplied alpha 去黑边规范。
> - **原始母版参考图（必须随 prompt 传入！）**：
>   - 角色 F 母版：`.../brain/85d1e7cd-.../tinybot_shaggy_green_chrome_v2_1797726588057.jpg`
>   - 角色 G 母版：`.../brain/85d1e7cd-.../tinybot_obsidian_fuzzball_chrome_keycap_1797726573893.jpg`
>   - **液态铬材质母版**：`.../brain/85d1e7cd-.../liquid_chrome_ui_icons_sheet_v2_1797727575947.jpg`（含屏幕、文件夹、`>_`、四角星！）

---

## 0. 生成工作流铁律（Reference Pairing Rule）

每次生成 **任何** tinybots 角色场景图或道具图，**必须同时传入至少 2 张参考图**：
1. **角色参考**：对应颜色的原始母图（锁住蛋形/豆袋比例、乱毛质感、眼珠比例、嘴形、固定配饰与鞋靴）。
2. **材质参考**：`liquid_chrome_ui_icons_sheet_v2_1797727575947.jpg`（锁住所有手持道具、耳机、护目镜、文件夹、光标、四角星、笔记本、放大镜、铃铛、礼盒等 **膨胀圆润液态铬** 的高对比镜面反射与厚实倒角！）。

> **为什么 v4 道具质感不对**：v4 只传了角色图、没传液态铬图标参考图，也没有写入 `inflated / puffy / mirror-finish / obsidian-black glass recess` 这组原始关键词，导致生成出了偏薄、发灰、像褶皱锡纸或普通拉丝铝的道具。

---

## 1. Global Family Style Prompt Block（角色整体风格固定词 · 英文复用块）

```text
Museum-grade physical studio 3D designer-toy photograph in the surreal, cheeky, high-fashion streetwear aesthetic of Cash App's BUCK-era Twitter/X marketing visuals.

PROPORTIONS & SILHOUETTE:
An iconic, slightly taller vertical bean-oval plush puff (~70% of total height, NOT overly wide/squat) with short drooping fluffy arms held slightly outward away from the waist (clear small negative-space gap under the armpits), resting on hilariously tiny stubby furry legs visibly peeking out above the shoe collars.

CAMERA & LENS (CRITICAL — MATCH DEC 20 GEMINI MASTERS):
Straight-on EYE-LEVEL studio product photograph shot on an 85mm–100mm telephoto lens (flat, minimal perspective distortion — NOT elevated top-down angle, NOT wide-angle!). Horizontal soles sit flat on one level baseline; minimal top-down view of shoe toe boxes; toes point mostly forward with only a tiny natural turn-out.

3-TIER FOOTWEAR SCALE RULE (STRICTLY UNIFIED ACROSS THE LINEUP):
- Tier 1 — Low/regular shoes (anchor = original Dec 20 `obsidian` compact emerald-green ankle shoes, ~12–13% height, narrow rounded toe): `obsidian` emerald shoes, `honey` Option A cream×black court sneakers.
- Tier 2 — High-top boots (anchor = original Dec 20 `mint-deep`/`apricot`/`blossom` slim-shaft chunky boots, ~16–18% height): `mint-deep` matte-black chelsea boots (emerald `#05CA47` sole + chrome toe bumper), `apricot` cream laced boots, `blossom` pink/white mary-jane boots.
- Tier 3 — Mid-top sneakers (strictly halfway in collar height & overall bulk between Tier 1 and Tier 2, ~14–15% height): `citron` slate-grey & citron-lime sporty sneakers.

FUR MATERIAL:
Long-pile, naturally parted, flowing shaggy faux-fur mohair matching the original 2026-12-20 Gemini master renders: distinct, silky, softly tapered, slightly wavy hair locks/clumps that drape organically downward and outward with gentle tactile softness (think real premium long-pile plush mohair toy fur — NOT blurry cotton-candy/sheep fleece, NOT fuzzy halo puff, AND NOT crispy wet spiky needles). Soft wrap studio lighting gives gentle velvety sheen across each lock without harsh crunchy edge sharpening.

FACE & ATTITUDE:
Nestled directly inside the wild shaggy fur are two oversized, close-set (nearly touching), glossy convex porcelain-white cartoon eyeballs with bold jet-black pupils and crisp specular catchlights, plus a tiny sculpted glossy matte-black smirk line (witty deadpan internet-culture attitude — NO nursery-baby grin, NO open mouth, NO teeth, NO human eyebrows, NO visible neck, NO separate face patch).

LIGHTING & OUTPUT:
High-contrast editorial gallery studio lighting, dramatic crisp rim light separating every wild shaggy fur strand cleanly, completely transparent background (native RGBA alpha), zero floor, zero ground shadow, generous empty margin all around.
```

---

## 2. Liquid-Chrome Prop & Accessory Material Block（液态铬道具固定词 · 英文复用块）

```text
ALL metallic props, accessories, hardware, and UI objects (laptop, folder, cursor arrow, 4-point star charm, headphones, ski goggles, magnifying glass, handbell, parcel box) MUST strictly match the attached liquid-chrome icon reference sheet:
- Form: chunky, plump, inflated, sculptural 3D forms with thick softly rounded pillowy beveled edges (like poured molten mercury frozen into a collectible toy — NOT thin sheet metal, NOT sharp flat plates, NOT crumpled foil).
- Finish: hyper-polished mirror-finish liquid-chrome silver metal with bold high-contrast reflections — bright softbox white reflection strips, deep obsidian-black reflection bands, cool graphite shadows, and subtle ambient bounce tint of the character's fur color.
- Contrast details: any screen, keyhole, recessed slot, or inner cavity is sleek glossy recessed obsidian-black glass (#111413).
- Scale: slightly oversized chunky tactile sculpture proportions that read unmistakably even at small UI sizes.
```

---

## 3. Strict Negative / Avoid Rules（每张必带约束）

```text
STRICT AVOID: human eyebrows, open mouth, wide grinning mouth, teeth, tongue, separate plush face mask/patch, visible neck, long thin arms, thin crumpled tin foil, dull matte grey aluminum, cheap flat plastic props, Apple logo, dollar sign ($), text, letters, numbers, labels, watermarks, floor plane, cast ground shadow, baked colored studio backdrop.
```

---

## 4. 6 色固定角色锚点块（无内置名字 · 100% 对齐原版 `lineup-6`）

> 名字留给用户自己取；以下全部使用主题色 ID + 中文色名。

| 颜色 ID | 固定毛色 | 固定头/身/手持配饰（对齐 `lineup-6`） | 固定眼神与神态 | 鞋靴设定 |
|---|---|---|---|---|
| `mint-deep`（翡翠绿） | Electric emerald green `#00C84B` / `#05CA47` | 额头 **EXACT original Dec 20 Gemini wraparound ski goggles**（**细利银色镜框 + 清晰拱形鼻桥切口 + 一体式纯液态铬镜面宽曲面护目镜片（严禁黑色玻璃、严禁膨胀气球粗框）+ 同色编织松紧头带**）+ **inflated mirror-chrome 3D mouse cursor arrow** | 半垂眼酷酷斜视、调皮小坏笑 | **Option C 升级款：哑光黑切尔西短靴 + 液态铬镜面圆鞋头/后跟拉环 + 翡翠绿 `#05CA47` 厚底锯齿底边** |
| `obsidian`（曜石黑） | Jet obsidian black `#0E1010`（加冷灰毛边轮廓高光以便深浅底均清晰） | 双侧歪歪小绒耳 + **puffed mirror-chrome 4-point sparkle star charm**（黑编织细绳环挂 / 掌心悬浮） | 超大瓷白凸面死鱼眼、**光滑瓷白半垂上眼皮（对齐原版主 logo，严禁灰色眼皮！）**、**无嘴（NO mouth）** | Tier 1 原版 compact 霓虹翡翠绿 `#00E055` 低帮圆头鞋（统一尺码基准） |
| `citron`（青柠） | Acid citron lime `#B8EA32` / `#C0D956` | **inflated mirror-chrome wireless over-ear headphones**（**挂在脖子上**，黑色哑光耳垫，无多余雷达板） | 合照保留俏皮挑眉；单人态双眼自然睁开、灵动斜瞟、极简小坏笑 | Trim, compact slate-grey & citron-lime high-top sporty sneakers（横向尺寸略小于厚底靴，比例统一，+ 液态铬小饰件） |
| `apricot`（暖杏） | Vibrant warm apricot `#F69448` / `#F6A35D` | **puffed mirror-chrome rounded folder**（厚实圆角膨胀造型，对齐图标 `files.webp`！贯穿全场景） | 合照与 `Done` 保留活泼单眼 wink；`Idle / Working / Searching / Waiting` **双眼自然对称睁开** | Tier 2 原版细靴筒奶油白系带高帮靴（黑厚底） |
| `honey`（暖蜜） | Golden honey yellow `#F2C438` / `#E8BE47` | 低架 **glossy matte-black retro sunglasses**（眼皮从镜框上方放松露出） | 慵懒松弛半垂眼、淡定小微笑（眨眼时镜框上方金色眼皮清晰闭合） | **已选定 Option A：奶油白×黑复古德训滑板鞋 + 生胶底 + 液态铬鞋扣/后跟夹（尺寸克制紧凑，略小于厚底靴，与全员鞋比例统一）** |
| `blossom`（樱花粉） | Soft sakura blossom pink `#FF5FA2` | **完整保留原版**粉白缎面大蝴蝶结 + 小花 + 心形与星形发夹 + 珍珠（**金属星/心小夹保持液态铬镜面质感**） | 紧挨着的大圆瓷白眼 + 俏皮小睫毛 + 甜美小闭嘴笑 | Pink-and-white chunky platform mary-jane boots（原版） |

---

## 5. 桌面端主屏 `obsidian-solo` 魅力法则与主 Logo 规范

### 标志性表情适度原则（Signature Expression Restraint）
- 每个角色可以有自己标志性的表情（如 `blossom` 合照微斗鸡眼、`apricot` 俏皮眨眼、`citron` 挑眉酷笑、`obsidian` 冷面死鱼眼），但**不要每一张图里都锁死重复**；
- 个人场景以**放松自然**的状态为主，整套 6 态里只保留 **1～2 张** 标志性表情作为记忆点，整体更鲜活自然。

### 主 Logo（`app-icon.png`）定稿
- **保持原版主 logo**（瓷白光滑半垂上眼皮 + 淡定直视瞳孔 + 翡翠绿圆角方框 + 曜石黑歪耳长毛头胸构图）。
- `obsidian` 全场景的上眼皮颜色统一对齐原版主 logo，使用**光滑瓷白上眼皮（glossy porcelain-white）**，不再使用灰白色/冷灰色眼皮。

### 从桌面端主屏 `obsidian-solo.webp` 抽出的 3 条通用状态气质法则（适用于全 6 色）
1. **不对称举手 + 悬浮/激活标志道具**：避免双手机械下垂，单手自然抬起在胸/肩侧呈现本色标志性液态铬道具（如 `obsidian` 托起悬浮四角星、`mint-deep` 抬手展示 3D 光标、`apricot` 翻开/递出圆角文件夹、`citron` 轻扶耳机听信号、`honey` 举杯或微推墨镜、`blossom` 胸前举拍立得/递礼盒）。
2. **轻微重心偏移与肩头倾角**：双脚与双肩打破绝对镜像僵硬站姿，允许 3–5° 的松弛歪头或轻微单脚前探，让角色有「正在陪你做事」的活人感。
3. **松弛酷感眼神**：直视/斜瞟带一点克制的淡定与小调皮，不瞪眼假笑、不做幼态表情。

---

## 6. 场景与后续真动效原则（定稿后再执行）

1. **先静态后动效**：本 Prompt 规范经你确认 + 拍板 `honey` 新鞋款后，我们先用这套 **双参考图 + 固定词** 重出 **高质量静态关键帧**（基础立姿 + 工作 A/B + 搜索/等待/完成）。
2. **禁止统一缩放假动图**：后续制作动图时，严格按每个颜色的性格做**真部位运动**（如：`mint-deep` 抬右脚+举光标、`obsidian` 稳坐动小手与双耳、`citron` 摇脑踩拍+扶耳机、`apricot` 转身翻液态铬文件夹、`honey` 单手打字↔端咖啡推墨镜、`blossom` 托腮想点子+蝴蝶结弹性滞后）。
3. **机位锁死**：同一角色的 `Working A` 和 `Working B` 必须锁死笔记本角度与坐姿接地点，避免切换时机身跳动。
