import type { ApiWorkV2, WorkExecutor, WorkNeeds, WorkState } from "@tinybots/protocol";
import { agoLabel, finishedLabel, validTimestamp } from "@/lib/when";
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
  switch (stalled.reason) {
    case "question":
      return { label: "Needs answer", detail: `Waiting for your answer · ${when}` };
    case "approval":
      return { label: "Needs approval", detail: `Waiting for your approval · ${when}` };
    case "secret":
      return { label: "Needs secret", detail: `Waiting for a secret · ${when}` };
    default:
      return { label: "Stalled", detail: `Stopped before it finished · ${when}` };
  }
}

/** Tool rounds of a Work, and how long it has gone on without the owner. */
export function workRoundsText(
  work: Pick<ApiWorkV2, "toolRounds" | "roundsWithoutOwner">,
): string | null {
  if (work.roundsWithoutOwner) {
    return `${work.roundsWithoutOwner}+ rounds since you last wrote`;
  }
  if (work.toolRounds <= 0) return null;
  return `${work.toolRounds} ${work.toolRounds === 1 ? "round" : "rounds"}`;
}

export function workNeedsInbox(work: Pick<ApiWorkV2, "state" | "needs">): boolean {
  return work.state === "needs_you" && (work.needs === "approval" || work.needs === "secret");
}

/** The computer a Work is pinned to, using its current name when known. */
export function workMachineLabel(
  work: Pick<ApiWorkV2, "targetMachineId">,
  machines: readonly { id: string; name: string }[],
): string | null {
  if (!work.targetMachineId) return null;
  return machines.find((machine) => machine.id === work.targetMachineId)?.name ?? work.targetMachineId;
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
    case "grok":
      return "Grok Build";
    default:
      return executor.charAt(0).toUpperCase() + executor.slice(1);
  }
}

export function workDurationLabel(
  work: Pick<ApiWorkV2, "startedAt" | "finishedAt" | "state">,
  now: number,
): string | null {
  const startedAt = validTimestamp(work.startedAt);
  if (startedAt === null) return null;
  const end =
    validTimestamp(work.finishedAt) ?? (work.state === "running" ? validTimestamp(now) : null);
  if (end === null) return null;
  return formatElapsed(Math.max(0, end - startedAt));
}

export function workFinishedLabel(
  work: Pick<ApiWorkV2, "finishedAt">,
  now: number,
): string | null {
  const at = validTimestamp(work.finishedAt);
  if (at === null) return null;
  return finishedLabel(at, now) || null;
}
