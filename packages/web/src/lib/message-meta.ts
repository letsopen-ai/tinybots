import type { ApiMemoryUse, ApiMessageUsage, ApiToolUse } from "@tinybots/protocol";
import { durationUseText, showsUsage, tokenUseText } from "./message-usage";

/**
 * Message metadata shown under assistant replies. These helpers decide how
 * much of it is spelled out at rest; the detailed figures stay expandable.
 */

/** Detailed tool-call usage, shown inside the expanded metadata disclosure. */
export function formatToolUse(toolUse: ApiToolUse): string {
  if (toolUse.limit !== undefined && toolUse.limit !== null) {
    return `Tool calls: ${toolUse.used}/${toolUse.limit}`;
  }
  return `Tool calls: ${toolUse.used}`;
}

/**
 * The main-chat tool-call budget is quiet by default. Only a nearly spent or
 * spent budget earns a restrained hint; the full count stays in the tooltip
 * and in the expanded message metadata.
 */
export function toolBudgetHint(toolUse: ApiToolUse): string | null {
  if (toolUse.limit === undefined || toolUse.limit === null || toolUse.used <= 0) {
    return null;
  }
  const remaining = toolUse.limit - toolUse.used;
  if (remaining <= 0) return "tool budget used up";
  if (remaining === 1) return "1 tool call left";
  return null;
}

/** Matches the reply's old visibility rule: a limit or at least one call. */
export function showsToolUse(toolUse: ApiToolUse | undefined): toolUse is ApiToolUse {
  return (
    toolUse !== undefined &&
    ((toolUse.limit !== undefined && toolUse.limit !== null) || toolUse.used > 0)
  );
}

export function memoryUseText(memoryUse: ApiMemoryUse): string {
  return `Used ${memoryUse.used} of ${memoryUse.total} memories`;
}

/**
 * Summary on the collapsed metadata button: counts only, plus any budget hint,
 * provider-reported tokens and the reply's elapsed time. Missing or zero tokens
 * and unmeasured time contribute nothing.
 */
export function messageMetaSummary(
  toolUse?: ApiToolUse,
  memoryUse?: ApiMemoryUse,
  usage?: ApiMessageUsage,
): string | null {
  const parts: string[] = [];
  if (showsToolUse(toolUse)) {
    const count = `${toolUse.used} ${toolUse.used === 1 ? "tool" : "tools"}`;
    const hint = toolBudgetHint(toolUse);
    parts.push(hint ? `${count} · ${hint}` : count);
  }
  const tokens = tokenUseText(usage);
  if (tokens) parts.push(tokens);
  const duration = durationUseText(usage);
  if (duration) parts.push(duration);
  if (memoryUse) parts.push(`${memoryUse.used}/${memoryUse.total} memories`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function hasMessageMetadata(
  toolUse?: ApiToolUse,
  memoryUse?: ApiMemoryUse,
  usage?: ApiMessageUsage,
): boolean {
  return showsToolUse(toolUse) || memoryUse !== undefined || showsUsage(usage);
}
