import { useId, useState } from "react";
import type { ApiMemoryUse, ApiToolUse } from "@tinybots/protocol";
import {
  formatToolUse,
  hasMessageMetadata,
  memoryUseText,
  messageMetaSummary,
  showsToolUse,
} from "@/lib/message-meta";
import { Icon } from "./Icon";

/**
 * Assistant message metadata folded behind a small disclosure. The summary is
 * quiet and count-only; the detailed tool-call and memory figures appear after
 * expanding and can be collapsed again.
 */
export function MessageMetadata({
  toolUse,
  memoryUse,
}: {
  toolUse?: ApiToolUse;
  memoryUse?: ApiMemoryUse;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (!hasMessageMetadata(toolUse, memoryUse)) return null;
  const summary = messageMetaSummary(toolUse, memoryUse);
  return (
    <>
      <button
        type="button"
        className="messageMetaToggle"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="right" size={12} className="metaChevron" />
        <span>{summary}</span>
      </button>
      {open ? (
        <div className="messageMetaDetails" id={panelId}>
          {showsToolUse(toolUse) ? <span>{formatToolUse(toolUse)}</span> : null}
          {memoryUse ? <span>{memoryUseText(memoryUse)}</span> : null}
        </div>
      ) : null}
    </>
  );
}
