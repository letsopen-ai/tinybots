# Issue 368 screenshots

Captured from the local web dev server with `?demo=1&work=1`.

- `mobile-light-before.png` — 390×844 mobile chat info menu before the fix. "Work in this chat" lists only active Works; the completed demo Work is missing.
- `mobile-light-after.png` — 390×844 after the fix. Completed "Shortlist Kyoto Station hotels" appears under the active Works with its `Done` badge, completion time, and duration.
- `mobile-light-after-multiple.png` — 430×932 after the fix with two additional temporary demo fixtures (not committed) to show newest-completion-first ordering: "Book airport transfer" (Done, 2:34 PM), "Shortlist Kyoto Station hotels" (Done, 2:29 PM), "Change seat assignment" (Failed, 2:24 PM).
- `desktop-before.png` / `desktop-after.png` — 1280×900 desktop. There is no separate compact chat-info Work menu on desktop; per-origin-chat Works are the inline `WorkResultCard`s in the thread, which already show completed Works. Included as audit evidence only.
