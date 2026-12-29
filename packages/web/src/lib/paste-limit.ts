import { type ClipboardEvent, useState } from "react";
import { MAX_MESSAGE_CHARS } from "@tinybots/protocol";

export const PASTE_CUT_NOTE = `Your paste was too long, so part of it was left out. A message can have up to ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`;

/** The browser cuts a paste at `maxLength` without saying so. This notices it. */
export function usePasteLimit(value: string) {
  const [cut, setCut] = useState(false);
  return {
    pasteCut: cut && value.length >= MAX_MESSAGE_CHARS,
    pasteProps: {
      maxLength: MAX_MESSAGE_CHARS,
      onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
        const { value: before, selectionStart, selectionEnd } = event.currentTarget;
        const kept = before.length - (selectionEnd - selectionStart);
        const pasted = event.clipboardData.getData("text").replace(/\r\n/g, "\n").length;
        setCut(kept + pasted > MAX_MESSAGE_CHARS);
      },
    },
  };
}
