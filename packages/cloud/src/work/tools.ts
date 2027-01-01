import {
  defineTool,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  WORK_EXECUTORS,
  WORK_MESSAGE_MODES,
  WORK_WHEN_DONE,
  type Origin,
  type WorkExecutor,
  type WorkMessageMode,
  type WorkWhenDone,
} from "@tinybots/protocol";
import type { MemoryToolOutcome } from "../bot/tools";

export interface WorkToolRun {
  id: string;
  sessionId: string;
  timeZone: string;
  origin: Origin;
  workId?: string | null;
}

export type WorkControlAction = "pause" | "resume" | "stop";

export interface WorkToolDeps {
  currentRun(conversationId?: string | number): WorkToolRun | null;
  verifyRunToken(runId: string, toolName?: string): Promise<boolean>;
  checkCeiling?(runId: string): Promise<string | null>;
  recordToolCall(input: {
    runId: string | null;
    callId: string;
    toolName: string;
    status: "started" | "finished" | "error";
    output?: string;
    machineName?: string;
  }): void;
  startWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    timeZone: string;
    title: string;
    brief: string;
    executor?: WorkExecutor;
    whenDone?: WorkWhenDone;
    machine?: string;
  }): Promise<MemoryToolOutcome>;
  readWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId?: string;
  }): Promise<MemoryToolOutcome>;
  controlWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    action: WorkControlAction;
  }): Promise<MemoryToolOutcome>;
  sendToWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    message: string;
    when: WorkMessageMode;
  }): Promise<MemoryToolOutcome>;
  askOwnerFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    question: string;
  }): Promise<MemoryToolOutcome>;
}

export type WorkToolName = "start_work" | "read_work" | "control_work" | "send_to_work";
export type WorkThreadToolName = "ask_owner";
export type AnyWorkToolName = WorkToolName | WorkThreadToolName;

export const WORK_TOOL_NAMES: readonly WorkToolName[] = [
  "start_work",
  "read_work",
  "control_work",
  "send_to_work",
];

export const WORK_THREAD_TOOL_NAMES: readonly WorkThreadToolName[] = ["ask_owner"];

type ToolOutcome = ToolExecutionResult | ToolPark;

async function runWorkTool(
  deps: WorkToolDeps,
  toolName: WorkToolName,
  api: { callId: string; conversationId: string | number },
  execute: (run: WorkToolRun) => Promise<MemoryToolOutcome>,
): Promise<ToolOutcome> {
  const run = deps.currentRun(api.conversationId);
  const runId = run?.id ?? null;
  if (!run) {
    const text = "No active run.";
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  if (run.workId) {
    const text = `Tool '${toolName}' is not available inside a Work thread.`;
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  if (!(await deps.verifyRunToken(run.id, toolName))) {
    const text = "Run credential is missing or expired.";
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  const ceiling = await deps.checkCeiling?.(run.id);
  if (ceiling) {
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: ceiling });
    return { isError: true, output: [{ type: "text", text: ceiling }] };
  }
  deps.recordToolCall({ runId, callId: api.callId, toolName, status: "started" });
  const outcome = await execute(run);
  deps.recordToolCall({
    runId,
    callId: api.callId,
    toolName,
    status: outcome.ok ? "finished" : "error",
    output: outcome.text,
  });
  return outcome.ok
    ? { output: [{ type: "text", text: outcome.text }] }
    : { isError: true, output: [{ type: "text", text: outcome.text }] };
}

async function runWorkThreadTool(
  deps: WorkToolDeps,
  toolName: WorkThreadToolName,
  api: { callId: string; conversationId: string | number },
  execute: (run: WorkToolRun & { workId: string }) => Promise<MemoryToolOutcome>,
): Promise<ToolOutcome> {
  const run = deps.currentRun(api.conversationId);
  const runId = run?.id ?? null;
  if (!run) {
    const text = "No active run.";
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  if (!run.workId) {
    const text = `Tool '${toolName}' is only available inside a Work thread.`;
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  if (!(await deps.verifyRunToken(run.id, toolName))) {
    const text = "Run credential is missing or expired.";
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: text });
    return { isError: true, output: [{ type: "text", text }] };
  }
  const ceiling = await deps.checkCeiling?.(run.id);
  if (ceiling) {
    deps.recordToolCall({ runId, callId: api.callId, toolName, status: "error", output: ceiling });
    return { isError: true, output: [{ type: "text", text: ceiling }] };
  }
  deps.recordToolCall({ runId, callId: api.callId, toolName, status: "started" });
  const outcome = await execute({ ...run, workId: run.workId });
  deps.recordToolCall({
    runId,
    callId: api.callId,
    toolName,
    status: outcome.ok ? "finished" : "error",
    output: outcome.text,
  });
  return outcome.ok
    ? { output: [{ type: "text", text: outcome.text }] }
    : { isError: true, output: [{ type: "text", text: outcome.text }] };
}

export function createWorkTools(deps: WorkToolDeps): Record<AnyWorkToolName, ToolRegistration> {
  const startWork = defineTool({
    name: "start_work",
    description:
      "Start a background Work in its own thread so this chat stays responsive. Use for heavy, multi-step, coding-agent, or screen-control work — do not delegate quick 1-step lookups. Returns immediately with { work_id, state, executor, why } without waiting for completion. Pass machine only when the Work must run on one specific computer; omit it to let the app choose automatically.",
    replay: "safe",
    parameters: obj({
      title: str({ description: "Short clear title for the Work (1-120 chars)." }),
      brief: str({
        description: "Complete brief describing the goal, context, and finish line.",
      }),
      executor: opt(
        oneOf(WORK_EXECUTORS, {
          description:
            "Optional executor override ('auto', 'cloud_pi', 'codex', 'claude', 'antigravity', 'opencode', 'pi', 'grok'). Defaults to 'auto'.",
        }),
      ),
      when_done: opt(
        oneOf(WORK_WHEN_DONE, {
          description:
            "What happens when the Work finishes: 'continue' (default; record result and wake this chat when idle) or 'card' (record result only).",
        }),
      ),
      machine: opt(
        str({
          description:
            "Optional target computer: a computer name or id from list_computers. Omit to let the app choose automatically. When set, the Work is pinned to and runs on that computer only; if it is unknown, not allowed for this bot, offline, or paused the call fails and names the computer instead of routing elsewhere.",
        }),
      ),
    }),
    execute: (args, api) =>
      runWorkTool(deps, "start_work", api, (run) =>
        deps.startWorkFromTool({
          callId: api.callId,
          runId: run.id,
          sessionId: run.sessionId,
          timeZone: run.timeZone,
          title: args.title,
          brief: args.brief,
          executor: args.executor,
          whenDone: args.when_done,
          machine: args.machine,
        }),
      ),
  });

  const readWork = defineTool({
    name: "read_work",
    description:
      "List this bot's Works (when work_id is omitted) or read one Work's current state and result by work_id.",
    replay: "safe",
    parameters: obj({
      work_id: opt(str({ description: "Optional Work id (work_...) to inspect." })),
    }),
    execute: (args, api) =>
      runWorkTool(deps, "read_work", api, (run) =>
        deps.readWorkFromTool({
          callId: api.callId,
          runId: run.id,
          sessionId: run.sessionId,
          workId: args.work_id,
        }),
      ),
  });

  const controlWork = defineTool({
    name: "control_work",
    description: "Pause, resume, or stop one of this bot's Works by work_id.",
    replay: "safe",
    parameters: obj({
      work_id: str({ description: "The Work id (work_...) to control." }),
      action: oneOf(["pause", "resume", "stop"] as const, {
        description: "Control action: 'pause', 'resume', or 'stop'.",
      }),
    }),
    execute: (args, api) =>
      runWorkTool(deps, "control_work", api, (run) =>
        deps.controlWorkFromTool({
          callId: api.callId,
          runId: run.id,
          sessionId: run.sessionId,
          workId: args.work_id,
          action: args.action,
        }),
      ),
  });

  const sendToWork = defineTool({
    name: "send_to_work",
    description:
      "Send guidance, a follow-up, or an answer to one of this bot's Works by work_id. Never acts as an approval; always delivered as guidance text only. Use when='next_step' (default) to steer after the current step, or when='now' to interrupt the current step and restart on the same Work.",
    replay: "safe",
    parameters: obj({
      work_id: str({ description: "The Work id (work_...) to send guidance to." }),
      message: str({ description: "Guidance, follow-up instruction, or answer for the Work." }),
      when: opt(
        oneOf(WORK_MESSAGE_MODES, {
          description:
            "Delivery timing: 'next_step' (default; read after current step) or 'now' (interrupt current step and restart with guidance).",
        }),
      ),
    }),
    execute: (args, api) =>
      runWorkTool(deps, "send_to_work", api, (run) =>
        deps.sendToWorkFromTool({
          callId: api.callId,
          runId: run.id,
          sessionId: run.sessionId,
          workId: args.work_id,
          message: args.message,
          when: args.when ?? "next_step",
        }),
      ),
  });

  const askOwner = defineTool({
    name: "ask_owner",
    description:
      "Ask the owner a question when this Work cannot proceed without their answer. Ends the current Work turn in a needs_you (question) waiting state until the owner replies. Only available inside a Work thread.",
    replay: "safe",
    parameters: obj({
      question: str({
        description: "Clear, specific question the owner needs to answer before you continue.",
      }),
    }),
    execute: (args, api) =>
      runWorkThreadTool(deps, "ask_owner", api, (run) =>
        deps.askOwnerFromTool({
          callId: api.callId,
          runId: run.id,
          sessionId: run.sessionId,
          workId: run.workId,
          question: args.question,
        }),
      ),
  });

  return {
    start_work: startWork,
    read_work: readWork,
    control_work: controlWork,
    send_to_work: sendToWork,
    ask_owner: askOwner,
  };
}
