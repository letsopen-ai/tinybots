/**
 * Shared types for the first-class Work runtime.
 *
 * Worker-free so the cloud Worker and web app can both import them.
 * First-class Work is core and always enabled for every bot; legacy `source`
 * values (`"schedule"`, `"owner"`) are kept for existing stored records.
 */

export const SESSION_KINDS = ["chat", "work"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

export const WORK_STATES = [
  "queued",
  "running",
  "paused",
  "needs_you",
  "done",
  "failed",
  "stopped",
] as const;
export type WorkState = (typeof WORK_STATES)[number];

export const WORK_NEEDS = ["approval", "secret", "question"] as const;
export type WorkNeeds = (typeof WORK_NEEDS)[number];

/** Why a Work stopped moving: it waits for the owner, or its run is gone. */
export const WORK_STALL_REASONS = ["question", "approval", "secret", "no_run"] as const;
export type WorkStallReason = (typeof WORK_STALL_REASONS)[number];

export const WORK_EXECUTORS = [
  "auto",
  "cloud_pi",
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "pi",
  "grok",
] as const;
export type WorkExecutor = (typeof WORK_EXECUTORS)[number];

export const WORK_LOCAL_AGENTS = [
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "pi",
  "grok",
] as const;
export type WorkLocalAgent = (typeof WORK_LOCAL_AGENTS)[number];

export const WORK_WHEN_DONE = ["card", "continue"] as const;
export type WorkWhenDone = (typeof WORK_WHEN_DONE)[number];

export const WORK_SOURCES = ["chat", "schedule", "owner"] as const;
export type WorkSource = (typeof WORK_SOURCES)[number];

export const WORK_MESSAGE_AUTHORS = ["owner", "bot"] as const;
export type WorkMessageAuthor = (typeof WORK_MESSAGE_AUTHORS)[number];

export const WORK_MESSAGE_MODES = ["next_step", "now"] as const;
export type WorkMessageMode = (typeof WORK_MESSAGE_MODES)[number];

export const WORK_MESSAGE_STATUSES = ["waiting", "delivered", "withdrawn"] as const;
export type WorkMessageStatus = (typeof WORK_MESSAGE_STATUSES)[number];

export const WORK_SEND_STATUSES = [
  "will_be_read_next",
  "restarted",
  "reopened",
  "queued",
] as const;
export type WorkSendStatus = (typeof WORK_SEND_STATUSES)[number];

export interface ApiSendToWorkResult {
  ok: boolean;
  workId?: string;
  messageId?: string;
  status?: WorkSendStatus;
  waitingBehind?: string;
  note?: string;
  deduplicated?: boolean;
  work?: ApiWorkV2;
  message?: ApiWorkMessage;
  error?: string;
}

export const WORK_JOB_STATES = [
  "running",
  "done",
  "failed",
  "limit_hit",
  "cancelled",
  "unknown",
] as const;
export type WorkJobState = (typeof WORK_JOB_STATES)[number];

export interface ApiWorkV2 {
  id: string;
  botId: string;
  title: string;
  brief: string;
  source: WorkSource;
  originSessionId: string | null;
  originRunId: string | null;
  originCallId: string | null;
  originMessageId: string | null;
  routineId: string | null;
  occurrenceKey: string | null;
  threadSessionId: string;
  state: WorkState;
  needs: WorkNeeds | null;
  whenDone: WorkWhenDone;
  executor: WorkExecutor;
  executorLocked: boolean;
  /** The executor before the last switch, by the owner or after a limit. */
  switchedFrom?: string | null;
  /** Set when the Work has been stuck for too long, until the owner dismisses it. `since` is when that began. */
  stalled?: { reason: WorkStallReason; since: number };
  targetMachineId: string | null;
  targetCwd: string | null;
  currentRunId: string | null;
  resultSummary: string | null;
  resultMessageId: string | null;
  toolRounds: number;
  /** The last multiple of 500 tool rounds it reached since the owner last wrote. Only a note: nothing stops. */
  roundsWithoutOwner?: number;
  chainDepth: number;
  reportedAt: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface ApiWorkMessage {
  id: string;
  workId: string;
  author: WorkMessageAuthor;
  text: string;
  ownerMessageId: string | null;
  mode: WorkMessageMode;
  status: WorkMessageStatus;
  createdAt: number;
  deliveredAt: number | null;
}

export interface ApiWorkJob {
  callId: string;
  workId: string;
  runId: string;
  agentId: string;
  machineId: string;
  cwd: string;
  state: WorkJobState;
  usedTokens: number | null;
  startedAt: number;
  endedAt: number | null;
}

/** Compact live summary of a running Work associated with a paired computer. */
export interface ApiRunningWork {
  machineId: string;
  id: string;
  title: string;
  botId: string;
  state: WorkState;
  executor: WorkExecutor;
  runId?: string | null;
  agentId?: WorkLocalAgent;
  cwd?: string;
  jobState?: WorkJobState;
  startedAt?: number | null;
}

export type ApiWorkControlAction = "pause" | "resume" | "stop";

export interface ApiWorkListResponse {
  works: ApiWorkV2[];
}

export interface ApiWorkDetailResponse {
  work: ApiWorkV2;
  messages: ApiWorkMessage[];
  jobs: ApiWorkJob[];
}

export interface ApiWorkMessageRequest {
  text: string;
  mode?: WorkMessageMode;
  messageId?: string;
}

export interface ApiWorkControlRequest {
  action: ApiWorkControlAction;
}

/** Hides one stalled notice. `since` names it, so a newer one stays. */
export interface ApiWorkDismissRequest {
  since: number;
}

/** Who could take over a paused or stopped Work, on the computer that has its files. */
export interface ApiWorkSwitchOptions {
  /** That computer's name, if this bot may use it. */
  computer: string | null;
  agents: {
    agent: WorkLocalAgent;
    /** Why it can not take over now. */
    blocked: "signed_out" | "not_installed" | "limit" | null;
    /** When a used-up limit resets, if known. */
    resetAt: number | null;
  }[];
  /** Why nobody can take over, in one sentence. */
  problem: string | null;
}

export interface ApiWorkSwitchRequest {
  agent: WorkLocalAgent;
}

export interface ApiWorkControlResult {
  ok: boolean;
  work?: ApiWorkV2;
  error?: string;
}

export function isTerminalWorkState(state: WorkState): boolean {
  return state === "done" || state === "failed" || state === "stopped";
}

/** True only while a Work is actively running and has not stalled. Queued, paused, waiting, stalled and terminal Work are not working. */
export function isWorkRunning(work: Pick<ApiWorkV2, "state" | "stalled">): boolean {
  return work.state === "running" && !work.stalled;
}
