import type {
  AgentActivityEvent,
  AgentActivitySnapshot,
  CallActivityState,
  CallEventPayload,
} from "@tinybots/protocol";

/** UI model for one live (or recently finished) ACP-backed local agent call. */
export interface AgentTextBlock {
  id: string;
  kind: "message" | "thought";
  text: string;
}

export interface AgentToolCall {
  id: string;
  title: string;
  kind?: string;
  status: string;
  locations?: string[];
  content?: string;
}

export interface AgentPlanEntry {
  content: string;
  status: string;
  priority?: string;
}

export interface AgentPermissionRequest {
  approvalId: string;
  title: string;
  toolKind?: string;
  risk: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  expiresAt: number;
}

export interface AgentUsage {
  used: number;
  size: number;
  costAmount?: string;
  costCurrency?: string;
}

export interface AgentActivityState {
  callId: string;
  machineId: string;
  /** Highest applied per-call activity seq; older/duplicate events are ignored. */
  seq: number;
  updatedAt: number;
  runtime?: "acp" | "cli";
  agent?: string;
  agentName?: string;
  agentVersion?: string;
  canSteer: boolean;
  canPermission: boolean;
  status: CallActivityState;
  stopReason?: string;
  statusMessage?: string;
  blocks: AgentTextBlock[];
  tools: AgentToolCall[];
  plan: AgentPlanEntry[];
  usage?: AgentUsage;
  /** Pending permission requests keyed by approval id (parallel tools may ask together). */
  permissions: Record<string, AgentPermissionRequest>;
  permissionOutcome?: string;
  lastSteer?: { steerId: string; ok: boolean; outcome: string; message?: string };
}

export function newAgentActivity(callId: string, machineId = ""): AgentActivityState {
  return {
    callId,
    machineId,
    seq: 0,
    updatedAt: 0,
    canSteer: false,
    canPermission: false,
    status: "starting",
    blocks: [],
    tools: [],
    plan: [],
    permissions: {},
  };
}

/** Apply one event idempotently. Returns a new state object (never mutates). */
export function applyAgentActivityEvent(
  state: AgentActivityState,
  entry: AgentActivityEvent,
  machineId?: string,
): AgentActivityState {
  if (entry.seq <= state.seq) return state;
  const next: AgentActivityState = {
    ...state,
    seq: entry.seq,
    updatedAt: entry.ts,
    machineId: machineId ?? state.machineId,
  };
  const event: CallEventPayload = entry.event;
  switch (event.kind) {
    case "started":
      next.runtime = event.runtime;
      next.agent = event.agent;
      next.agentName = event.agent_name;
      next.agentVersion = event.agent_version;
      next.canSteer = event.can_steer;
      next.canPermission = event.can_permission;
      next.status = next.status === "starting" ? "running" : next.status;
      break;
    case "message_delta":
    case "thought_delta": {
      const kind = event.kind === "message_delta" ? "message" : "thought";
      const index = next.blocks.findIndex((block) => block.id === event.block_id && block.kind === kind);
      if (index === -1) {
        next.blocks = [...next.blocks, { id: event.block_id, kind, text: event.text }];
      } else {
        next.blocks = next.blocks.map((block, i) =>
          i === index ? { ...block, text: block.text + event.text } : block,
        );
      }
      break;
    }
    case "tool_call": {
      const existing = next.tools.find((tool) => tool.id === event.tool_call_id);
      const tool: AgentToolCall = {
        id: event.tool_call_id,
        title: event.title,
        status: event.status,
        ...(event.tool_kind ? { kind: event.tool_kind } : existing?.kind ? { kind: existing.kind } : {}),
        ...(event.locations?.length ? { locations: event.locations } : existing?.locations ? { locations: existing.locations } : {}),
        ...(event.content !== undefined ? { content: event.content } : existing?.content !== undefined ? { content: existing.content } : {}),
      };
      next.tools = existing
        ? next.tools.map((item) => (item.id === tool.id ? tool : item))
        : [...next.tools, tool];
      break;
    }
    case "plan":
      next.plan = event.entries.map((entry) => ({
        content: entry.content,
        status: entry.status,
        ...(entry.priority ? { priority: entry.priority } : {}),
      }));
      break;
    case "usage":
      next.usage = {
        used: event.used,
        size: event.size,
        ...(event.cost_amount ? { costAmount: event.cost_amount } : {}),
        ...(event.cost_currency ? { costCurrency: event.cost_currency } : {}),
      };
      break;
    case "status":
      next.status = event.state;
      if (event.stop_reason) next.stopReason = event.stop_reason;
      if (event.message) next.statusMessage = event.message;
      if (event.state === "waiting_permission") {
        // keep existing permission details; otherwise the status alone is shown
      }
      if (event.state === "completed" || event.state === "failed" || event.state === "cancelled") {
        next.permissions = {};
      }
      break;
    case "permission_request":
      next.permissions = {
        ...next.permissions,
        [event.approval_id]: {
          approvalId: event.approval_id,
          title: event.title,
          ...(event.tool_kind ? { toolKind: event.tool_kind } : {}),
          risk: event.risk,
          options: event.options.map((option) => ({
            optionId: option.option_id,
            name: option.name,
            kind: option.kind,
          })),
          expiresAt: event.expires_at,
        },
      };
      delete next.permissionOutcome;
      next.status = "waiting_permission";
      break;
    case "permission_resolved": {
      const remaining = { ...next.permissions };
      delete remaining[event.approval_id];
      next.permissions = remaining;
      next.permissionOutcome = event.outcome;
      if (next.status === "waiting_permission" && Object.keys(remaining).length === 0) {
        next.status = "running";
      }
      break;
    }
    case "steer_resolved":
      next.lastSteer = {
        steerId: event.steer_id,
        ok: event.ok,
        outcome: event.outcome,
        ...(event.message ? { message: event.message } : {}),
      };
      break;
    default:
      break;
  }
  return next;
}

/** Rebuild a call's state from a replay snapshot (events are applied in seq order). */
export function reduceAgentActivitySnapshot(snapshot: AgentActivitySnapshot): AgentActivityState {
  const ordered = [...snapshot.events].sort((a, b) => a.seq - b.seq);
  let state = newAgentActivity(snapshot.callId, snapshot.machineId);
  for (const entry of ordered) {
    state = applyAgentActivityEvent(state, entry, snapshot.machineId);
  }
  return state;
}

/**
 * Idempotently merge a replay snapshot into any existing per-call state and
 * re-apply newer live WS events by `seq`. Because `updatedSince` queries are
 * inclusive (`created_at >= ?`), the same snapshot or overlapping same-ms
 * events may be delivered more than once; duplicate sequences are ignored.
 * For truncated snapshots, an already-populated local prefix is preserved by
 * folding only strictly newer `seq` events onto `existing`.
 */
export function mergeAgentActivitySnapshot(
  existing: AgentActivityState | undefined,
  snapshot: AgentActivitySnapshot,
  liveEvents: readonly AgentActivityEvent[] = [],
): AgentActivityState {
  const ordered = [...snapshot.events].sort((a, b) => a.seq - b.seq);
  const snapshotMaxSeq = ordered.length > 0 ? ordered[ordered.length - 1]!.seq : 0;
  const needsStartedHead =
    existing !== undefined &&
    existing.runtime === undefined &&
    ordered[0]?.event.kind === "started" &&
    ordered[0].seq <= existing.seq;

  let merged: AgentActivityState;
  if (
    existing &&
    existing.seq > 0 &&
    !needsStartedHead &&
    (snapshot.truncated === true || existing.seq >= snapshotMaxSeq)
  ) {
    merged = existing;
    for (const entry of ordered) {
      if (entry.seq > merged.seq) {
        merged = applyAgentActivityEvent(merged, entry, snapshot.machineId);
      }
    }
  } else {
    merged = reduceAgentActivitySnapshot(snapshot);
  }

  for (const entry of liveEvents) {
    if (entry.seq > merged.seq) {
      merged = applyAgentActivityEvent(merged, entry, snapshot.machineId);
    }
  }
  return merged;
}

export function agentActivityLabel(state: AgentActivityState): string {
  if (state.agent === "antigravity") return "Antigravity";
  if (state.agent === "claude") return "Claude Code";
  if (state.agent === "opencode") return "OpenCode";
  if (state.agent === "pi") return "Pi";
  if (state.agent === "codex") return "Codex";
  if (state.agent === "grok") return "Grok Build";
  return state.agent ?? "Local agent";
}

export function agentActivityIsActive(state: AgentActivityState): boolean {
  return (
    state.status === "starting" ||
    state.status === "running" ||
    state.status === "waiting_permission" ||
    state.status === "cancelling"
  );
}
