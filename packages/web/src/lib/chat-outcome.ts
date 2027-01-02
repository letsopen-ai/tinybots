import type { ApiMessageOutcome } from "@tinybots/protocol";
import type { Message, Session } from "./api";

const TOOL_CALL_LIMIT_NOTICE_PREFIX = "这次对话已达到工具调用上限（";

/** Whether an outcome is the main-chat tool-call cap notice. */
export function isToolCallLimitNotice(outcome: ApiMessageOutcome | undefined): boolean {
  return (
    outcome?.status === "notice" &&
    typeof outcome.text === "string" &&
    outcome.text.startsWith(TOOL_CALL_LIMIT_NOTICE_PREFIX)
  );
}

/** Whether an assistant message has any visible content rendered in the thread. */
export function hasVisibleAssistantContent(message: Message): boolean {
  if (message.role !== "assistant") return false;
  if (message.text.trim().length > 0) return true;
  if ((message.blocks?.length ?? 0) > 0) return true;
  if (message.rich !== undefined || message.richFallback !== undefined) return true;
  if ((message.images?.length ?? 0) > 0) return true;
  return false;
}

/**
 * Run IDs in a session that already have a visible assistant reply (stored,
 * hydrated from cache, or currently streaming).
 */
export function runIdsWithVisibleAssistantReply(
  session: Pick<Session, "messages" | "streamRunId" | "streamText" | "streamSpec" | "liveImages">,
): Set<string> {
  const runIds = new Set<string>();
  for (const message of session.messages) {
    if (message.runId && hasVisibleAssistantContent(message)) {
      runIds.add(message.runId);
    }
  }
  const hasLiveStream =
    Boolean(session.streamText?.trim()) ||
    Boolean(session.streamSpec) ||
    (session.liveImages?.length ?? 0) > 0;
  if (session.streamRunId && hasLiveStream) {
    runIds.add(session.streamRunId);
  }
  for (const image of session.liveImages ?? []) {
    if (image.runId) runIds.add(image.runId);
  }
  return runIds;
}

/**
 * Resolves the outcome to display for a message without mutating server data.
 * Legacy/defensive guard: suppresses a tool-call-limit notice when the same run
 * already produced a visible assistant reply. Time-limit notices and empty-reply
 * tool-call notices remain visible.
 */
export function visibleMessageOutcome(
  message: Message,
  runsWithVisibleReply: ReadonlySet<string>,
): ApiMessageOutcome | undefined {
  const { outcome } = message;
  if (!outcome) return undefined;
  if (
    message.role === "user" &&
    message.runId &&
    runsWithVisibleReply.has(message.runId) &&
    isToolCallLimitNotice(outcome)
  ) {
    return undefined;
  }
  return outcome;
}
