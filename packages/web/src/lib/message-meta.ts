import type { ApiMemoryUse, ApiToolUse } from "@tinybots/protocol";

/**
 * Message metadata shown under assistant replies. The data is unchanged; these
 * helpers only decide how much of it is spelled out at rest.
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

/** Summary on the collapsed metadata button: counts only, plus any budget hint. */
export function messageMetaSummary(
  toolUse?: ApiToolUse,
  memoryUse?: ApiMemoryUse,
): string | null {
  const parts: string[] = [];
  if (showsToolUse(toolUse)) {
    const count = `${toolUse.used} ${toolUse.used === 1 ? "tool" : "tools"}`;
    const hint = toolBudgetHint(toolUse);
    parts.push(hint ? `${count} · ${hint}` : count);
  }
  if (memoryUse) parts.push(`${memoryUse.used}/${memoryUse.total} memories`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function hasMessageMetadata(
  toolUse?: ApiToolUse,
  memoryUse?: ApiMemoryUse,
): boolean {
  return showsToolUse(toolUse) || memoryUse !== undefined;
}
