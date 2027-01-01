# tinybots menu-bar / tray icons

These are the Obsidian plush icons used by the desktop node's menu-bar extra
(macOS) and system tray (Windows/Linux). The silhouette keeps the mascot's
short, stubby, rounded ears folded slightly outward, soft cheek tufts, and
half-lidded deadpan D-shaped eyes with both pupils slightly left (never
cross-eyed). They replace the old procedural coloured-dot icons that used to
live in `src/tray.rs`.

The source of truth is [`scripts/generate-tray-icons.mjs`](../../../../scripts/generate-tray-icons.mjs).
It contains the hand-tuned vector silhouette and writes both the SVG masters in
`svg/` and the checked-in PNGs. Do not hand-edit the generated files; edit the
generator and run:

```sh
pnpm run icons:tray
```

The generator uses macOS AppKit through `scripts/render-svg.swift`, so run it on
a Mac with Xcode command line tools. Normal builds and CI never run it: they
compile the checked-in PNGs into `tinybots-node` with `include_bytes!`.

## Sizes and appearance

| File | Size | Used by |
| --- | --- | --- |
| `macos-<appearance>-<state>-44.png` | 44 px (22 pt @2x) | macOS menu bar, art box is 18 pt |
| `macos-<appearance>-working-dim-44.png` | 44 px (22 pt @2x) | second frame of the Working blink |
| `solid-<state>-32.png` | 32 px (16 pt @2x) | Windows and Linux tray |
| `solid-working-dim-32.png` | 32 px (16 pt @2x) | second frame of the Working blink |

macOS keeps the plush itself in the HIG-style monochrome ink that matches the
menu-bar appearance: dark ink on a light menu bar and light ink on a dark one.
Only the small status badge carries colour, so the overall mark still reads like
a native menu-bar extra. On every tray poll the node asks the native status
item's button for its effective appearance (via AppKit's best-match across
Aqua and Dark Aqua) and swaps between the `light` and `dark` assets when it
changes. That follows the menu bar's wallpaper tint and also works during
hidden autostart when no settings window exists; the settings-window theme is
only a fallback if the native status item is unavailable.

Windows/Linux cannot use template images, so the solid variants keep the
obsidian plush with a soft warm light rim, white half-lidded eyes and the same
coloured state badge. They stay readable on both dark taskbars and light panels.

## State badges

| State | Badge |
| --- | --- |
| Not paired | neutral grey hollow ring |
| Offline | neutral grey filled dot with a minus |
| Online | steady green filled dot |
| Working | green four-point sparkle, pulsing between bright and dim green |
| Paused | amber filled dot with two pause bars |

Only Working blinks: while at least one bot is working on this computer the icon
alternates between the bright and dim green sparkle frames on the 250 ms tray
poll, effectively about every 500 ms once the 450 ms threshold has elapsed.
Online stays a steady green dot; Paused stays a steady amber badge.

The shapes are shared between the macOS coloured badge and the Windows/Linux
solid badge, so the five states stay coherent across platforms.
