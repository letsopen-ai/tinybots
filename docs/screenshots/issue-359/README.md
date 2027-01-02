# Issue #359 screenshots

Captured from the built web app against a local mock API with `node scripts/capture-issue-359.mjs`. For each viewport, the script dispatches a synthetic image-only `ClipboardEvent` (carrying a PNG `File` through `DataTransfer`) on the focused composer textarea and waits for the mock upload to finish (**Ready**). On desktop, it then fills the draft text separately before capturing the pending state and clicking **Send**.

These screenshots demonstrate the composer layout and attachment flow against a local mock API only; native mobile clipboard behavior and browser-native mixed text insertion remain unverified.

- `pending-pasted-image-desktop.png` — After the synthetic image-only paste finishes uploading (**Ready**) and the desktop draft text is filled separately, the pending-attachments tray shows the preview, name, and **Ready** status alongside the draft text (desktop 1440×1000).
- `pending-pasted-image-mobile.png` — After the same synthetic image-only paste finishes uploading (**Ready**), the pending attachment renders on the mobile layout without horizontal overflow (mobile 390×844).
- `sent-image-desktop.png` — After clicking **Send** (the attachment upload had already finished before sending), the sent message bubble renders the uploaded image and text (desktop 1440×1000).
