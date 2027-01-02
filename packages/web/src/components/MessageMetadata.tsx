import { useId, useState } from "react";
import type { ApiMemoryUse, ApiMessageUsage, ApiToolUse } from "@tinybots/protocol";
import {
  formatToolUse,
  hasMessageMetadata,
  memoryUseText,
  messageMetaSummary,
  showsToolUse,
} from "@/lib/message-meta";
import {
  activeUseDetail,
  durationUseDetail,
  tokenUseDetail,
} from "@/lib/message-usage";
import { Icon } from "./Icon";

/**
 * Assistant message metadata folded behind a small disclosure. The summary is
 * quiet and count-only (tools, tokens, elapsed time); the detailed tool-call,
 * token, duration and memory figures appear after expanding and can be
 * collapsed again.
 */
export function MessageMetadata({
  toolUse,
  memoryUse,
  usage,
}: {
  toolUse?: ApiToolUse;
  memoryUse?: ApiMemoryUse;
  usage?: ApiMessageUsage;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (!hasMessageMetadata(toolUse, memoryUse, usage)) return null;
  const summary = messageMetaSummary(toolUse, memoryUse, usage);
  const tokens = tokenUseDetail(usage);
  const duration = durationUseDetail(usage);
  const active = activeUseDetail(usage);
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
          {tokens ? <span>{tokens}</span> : null}
          {duration ? <span>{duration}</span> : null}
          {active ? <span>{active}</span> : null}
          {memoryUse ? <span>{memoryUseText(memoryUse)}</span> : null}
        </div>
      ) : null}
    </>
  );
}
