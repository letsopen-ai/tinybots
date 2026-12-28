import type { ApiWorkV2, WorkExecutor, WorkNeeds, WorkState } from "@tinybots/protocol";
import { agoLabel } from "@/lib/when";
import { formatElapsed } from "../ActivityPanel";

export function workStateLabel(state: WorkState, needs: WorkNeeds | null): string {
  switch (state) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "needs_you":
      if (needs === "approval") return "Needs approval";
      if (needs === "secret") return "Needs secret";
      if (needs === "question") return "Needs answer";
      return "Needs you";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
  }
}

/** Badge and one line for a Work that is stuck. */
export function workStallText(
  stalled: NonNullable<ApiWorkV2["stalled"]>,
  now: number,
): { label: string; detail: string } {
  const when = agoLabel(stalled.since, now);
  return stalled.reason === "question"
    ? { label: "Needs answer", detail: `Waiting for your answer · ${when}` }
    : { label: "Stalled", detail: `Stopped before it finished · ${when}` };
}

export function workNeedsInbox(work: Pick<ApiWorkV2, "state" | "needs">): boolean {
  return work.state === "needs_you" && (work.needs === "approval" || work.needs === "secret");
}

export function executorLabel(executor: WorkExecutor | string): string {
  switch (executor) {
    case "auto":
      return "Auto";
    case "cloud_pi":
      return "Cloud Pi";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "opencode";
    case "pi":
      return "Pi";
    default:
      return executor.charAt(0).toUpperCase() + executor.slice(1);
  }
}

export function workDurationLabel(
  work: Pick<ApiWorkV2, "startedAt" | "finishedAt" | "state">,
  now: number,
): string | null {
  if (!work.startedAt) return null;
  const end = work.finishedAt ?? (work.state === "running" ? now : null);
  if (end === null) return null;
  return formatElapsed(Math.max(0, end - work.startedAt));
}
