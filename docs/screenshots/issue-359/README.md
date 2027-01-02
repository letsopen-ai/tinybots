# Issue #359 screenshots

Captured from the built web app against a local mock API with `node scripts/capture-issue-359.mjs`. The paste is a real `ClipboardEvent` carrying a PNG `File` through `DataTransfer`, dispatched on the focused composer textarea.

- `pending-pasted-image-desktop.png` — A pasted clipboard image appears in the composer's pending-attachments tray with its preview, name and **Ready** status, alongside the draft text (desktop 1440×1000).
- `pending-pasted-image-mobile.png` — The same paste event attaches the image on the mobile layout, without horizontal overflow (mobile 390×844).
- `sent-image-desktop.png` — After **Send**, the pasted image is uploaded and rendered in the sent message bubble with the text (desktop 1440×1000).
