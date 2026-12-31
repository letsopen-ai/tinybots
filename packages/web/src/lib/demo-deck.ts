import type {
  ApiLearnedMemory,
  ApiMemory,
  ApiMemoryBatch,
  ApiOutputItem,
  ApiRoutine,
  ApiSecretRequest,
  ApiWorkItem,
  ApiWorkMessage,
  ApiWorkV2,
} from "@tinybots/protocol";
import { memoryBatchText } from "@tinybots/protocol";
import type { AppSnapshot, AppState, TaskRun } from "./api";
import { type DeckData, emptyDeck } from "./deck";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** What the demo's unknown result was about to send. */
export const DEMO_CALL_ARGUMENTS = {
  to: "passport-office@example.com",
  subject: "Renewal appointment",
};

const DEMO_BATCH = "demo-memory-batch";

/** The demo's one batch: a memory added, one updated and one removed. */
export function demoMemoryBatch(state: AppState, batchId: string): ApiMemoryBatch | null {
  const receipt = state.sessions
    .flatMap((session) => session.memoryBatches ?? [])
    .find((item) => item.batchId === batchId);
  return receipt ? demoBatch(receipt.at, receipt.undone) : null;
}

function demoBatch(at: number, undone: boolean): ApiMemoryBatch {
  const memory = (id: string, text: string): ApiMemory => ({
    id,
    botId: "sunny",
    scope: "bot",
    kind: "fact",
    text,
    sourceSessionId: "tokyo",
    author: "bot",
    authorBotId: "sunny",
    createdAt: at,
    updatedAt: at,
  });
  const evidence = (quote: string) => [
    { sessionId: "tokyo", messageId: "tokyo-u1", start: 0, end: quote.length, quote },
  ];
  return {
    id: DEMO_BATCH,
    botId: "sunny",
    modelId: "google/sample",
    messageCount: 6,
    createdAt: at,
    undoneAt: undone ? at : null,
    changes: [
      {
        action: "added",
        memory: memory("mem-aisle", "Wants an aisle seat on flights over six hours."),
        previous: null,
        evidence: evidence("On long flights I always need the aisle"),
        current: !undone,
      },
      {
        action: "updated",
        memory: memory("mem-hotel-new", "Stays near Ueno station when in Tokyo."),
        previous: memory("mem-hotel-old", "Stays near Shinjuku station when in Tokyo."),
        evidence: evidence("I switched to hotels near Ueno"),
        current: !undone,
      },
      {
        action: "removed",
        memory: null,
        previous: memory("mem-osaka", "Is planning a trip to Osaka in May 2026."),
        evidence: evidence("Osaka is cancelled"),
        current: !undone,
      },
    ],
  };
}

/** Deck data for the demo bots, matching the chats in the demo snapshot. */
export function createDemoDecks(
  snapshot: AppSnapshot,
  now: number,
): Pick<AppState, "decks" | "routines" | "cancelledTasks" | "inboxCounts"> {
  const title = (sessionId: string): string =>
    snapshot.sessions.find((session) => session.id === sessionId)?.title ?? "";
  const finished = (
    botId: string,
    sessionId: string,
    minutesAgo: number,
    activeMs: number,
    result: string,
    extra: Partial<ApiWorkItem> = {},
  ): ApiWorkItem => ({
    runId: `demo-work-${sessionId}-${minutesAgo}`,
    botId,
    sessionId,
    sessionTitle: title(sessionId),
    origin: "chat",
    state: "done",
    waitingOn: null,
    startedAt: now - minutesAgo * MINUTE - activeMs,
    activeMs,
    clockStartedAt: null,
    action: null,
    computer: null,
    finishedAt: now - minutesAgo * MINUTE,
    result,
    offlineComputers: [],
    ...extra,
  });
  const learned = (memoryId: string, botId: string, sessionId: string): ApiLearnedMemory[] => {
    const memory = snapshot.memories.find((candidate) => candidate.id === memoryId);
    if (!memory) return [];
    return [
      {
        type: "memory",
        id: memory.id,
        botId,
        scope: memory.ownerBotId === null ? "global" : "bot",
        text: memory.text,
        at: memory.createdAt,
        sessionId,
        sessionTitle: title(sessionId),
      },
    ];
  };
  const scheduled = (
    routine: Pick<ApiRoutine, "id" | "botId" | "name" | "prompt" | "schedule" | "scheduleText"> &
      Partial<ApiRoutine>,
  ): ApiRoutine => ({
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    enabled: true,
    nextRunAt: null,
    lastRunAt: null,
    lastOutcome: null,
    lastReason: null,
    sessionId: null,
    createdAt: now - 72 * HOUR,
    ...routine,
  });
  const ready = (deck: Partial<DeckData>): DeckData => ({
    ...emptyDeck(),
    loaded: { work: true, inbox: true, learned: true, scheduled: true, works: true, outputs: true },
    ...deck,
  });

  const decks: Record<string, DeckData> = {};
  const routines: ApiRoutine[] = [];
  for (const bot of snapshot.bots) decks[bot.id] = ready({});

  const sunny = snapshot.bots.find((bot) => bot.id === "sunny");
  if (sunny) {
    const rule = "confirm details before booking, ";
    decks.sunny = ready({
      work: [
        finished("sunny", "kyoto", 2, 9_000, "Your hotel is a ten-minute walk from Kyoto Station."),
        finished("sunny", "passport", 3, 21_000, "Found your passport renewal receipt."),
      ],
      inbox: [
        {
          type: "approval",
          id: "demo-step-approval",
          botId: "sunny",
          sessionId: "tokyo",
          sessionTitle: title("tokyo"),
          runId: "demo-work-tokyo",
          kind: "step",
          stepKind: "pay",
          machineName: "MacBook Pro",
          question: "Book this flight for $842?",
          toolName: "ask_owner_first",
          connectorName: "MacBook Pro",
          createdAt: now - 30_000,
          expiresAt: now + 24 * HOUR,
        },
        {
          type: "approval",
          id: "demo-approval",
          botId: "sunny",
          sessionId: "kyoto",
          sessionTitle: title("kyoto"),
          runId: "demo-work-kyoto",
          toolName: "create_event",
          connectorName: "Calendar",
          createdAt: now - 4 * MINUTE,
          expiresAt: now + 24 * HOUR,
        },
        {
          type: "unknown",
          id: "demo-unknown",
          botId: "sunny",
          sessionId: "passport",
          sessionTitle: title("passport"),
          runId: "demo-work-passport",
          toolName: "send_email",
          target: { kind: "connector", id: "demo-mail", name: "Mail" },
          summary: "Send email in Mail",
          reason: "disconnected",
          status: "pending",
          createdAt: now - 12 * MINUTE,
          resolvedAt: null,
        },
      ],
      learned: [
        ...(sunny.soul.includes(rule)
          ? [
              {
                type: "soul" as const,
                id: "demo-soul",
                botId: "sunny",
                text: "Confirm details before booking.",
                at: now - 2 * HOUR,
                sessionId: "tokyo",
                sessionTitle: title("tokyo"),
                previousSoul: sunny.soul.replace(rule, ""),
                soul: sunny.soul,
                undoneAt: null,
                canUndo: true,
              },
            ]
          : []),
        ...learned("mem-nonstop", "sunny", "tokyo"),
        ...learned("mem-sfo", "sunny", "tokyo"),
      ],
    });
    routines.push(
      scheduled({
        id: "demo-task",
        botId: "sunny",
        name: "Check in for Tokyo",
        prompt: "Check me in for the Tokyo flight.",
        schedule: { kind: "once", at: now + 2 * HOUR },
        scheduleText: "once, in two hours",
        nextRunAt: now + 2 * HOUR,
      }),
      scheduled({
        id: "demo-routine",
        botId: "sunny",
        name: "Morning weather",
        prompt: "Tell me the weather in Tokyo.",
        schedule: { kind: "daily", time: "08:00" },
        scheduleText: "every day at 08:00",
        nextRunAt: now + 14 * HOUR,
      }),
      scheduled({
        id: "demo-routine-off",
        botId: "sunny",
        name: "Fare watch",
        prompt: "Look for cheaper fares.",
        schedule: { kind: "weekdays", days: [1], time: "09:00" },
        scheduleText: "every Monday at 09:00",
        enabled: false,
      }),
    );
  }
  if (snapshot.bots.some((bot) => bot.id === "pip")) {
    decks.pip = ready({
      work: [finished("pip", "weekly-report", 2, 14_000, "Only next week’s milestones are missing.")],
      learned: learned("mem-markdown", "pip", "project-notes"),
    });
    routines.push(
      scheduled({
        id: "demo-task-missed",
        botId: "pip",
        name: "Back up the drafts",
        prompt: "Copy the drafts to the shared folder.",
        schedule: { kind: "once", at: now - 5 * HOUR },
        scheduleText: "once, five hours ago",
        lastRunAt: now - 5 * HOUR,
        lastOutcome: "skipped",
        lastReason: "missed by more than an hour",
        missedAt: now - 3 * HOUR,
      }),
    );
  }

  return {
    decks,
    routines,
    cancelledTasks: [],
    inboxCounts: Object.fromEntries(
      Object.entries(decks).map(([botId, deck]) => [botId, deck.inbox.length]),
    ),
  };
}

/** The Work row for a demo run, built the way the backend builds a real one. */
export function demoWorkItem(
  state: AppState,
  run: TaskRun,
  end?: { state: "done" | "stopped"; result: string; at: number },
): ApiWorkItem {
  return {
    runId: run.id,
    botId: run.botId,
    sessionId: run.sessionId,
    sessionTitle: state.sessions.find((session) => session.id === run.sessionId)?.title ?? "",
    origin: "chat",
    state: end?.state ?? (run.paused ? "paused" : "running"),
    waitingOn: null,
    startedAt: run.startedAt,
    activeMs: run.activeMs ?? null,
    clockStartedAt: end ? null : (run.clockStartedAt ?? null),
    action: end ? null : (run.action ?? null),
    computer: end ? null : (run.computer ?? null),
    finishedAt: end?.at ?? null,
    result: end?.result ?? null,
    offlineComputers: [],
  };
}

/** The cards of the approvals in the demo's Inbox. */
export function addDemoApproval(state: AppState): void {
  const tokyo = state.sessions.find((session) => session.id === "tokyo");
  const stepItem = state.decks?.sunny?.inbox.find(
    (candidate) => candidate.type === "approval" && candidate.id === "demo-step-approval",
  );
  if (tokyo && stepItem?.type === "approval") {
    tokyo.approvals = [
      {
        id: stepItem.id,
        kind: "step",
        runId: stepItem.runId,
        botId: stepItem.botId,
        sessionId: stepItem.sessionId,
        connectorId: "mac",
        connectorName: "MacBook Pro",
        connectorHost: "",
        toolName: stepItem.toolName,
        arguments: {
          kind: "pay",
          question: "Book this flight for $842?",
          facts: [
            { label: "Flight", value: "TB 104 · Nonstop" },
            { label: "Route", value: "SFO to HND" },
            { label: "Seat", value: "14A (window)" },
            { label: "Total", value: "$842" },
          ],
          machineId: "mac",
          machineName: "MacBook Pro",
          target: "Book TB 104 for $842",
        },
        argsSummary: "Pay on MacBook Pro: Book this flight for $842?",
        step: {
          kind: "pay",
          question: "Book this flight for $842?",
          facts: [
            { label: "Flight", value: "TB 104 · Nonstop" },
            { label: "Route", value: "SFO to HND" },
            { label: "Seat", value: "14A (window)" },
            { label: "Total", value: "$842" },
          ],
          machineId: "mac",
          machineName: "MacBook Pro",
          target: "Book TB 104 for $842",
          grantExpiresAt: null,
          result: null,
        },
        status: "pending",
        decision: null,
        createdAt: stepItem.createdAt,
        expiresAt: stepItem.expiresAt,
        resolvedAt: null,
      },
    ];
  }
  const kyoto = state.sessions.find((session) => session.id === "kyoto");
  const item = state.decks?.sunny?.inbox.find(
    (candidate) => candidate.type === "approval" && candidate.id === "demo-approval",
  );
  if (!kyoto || item?.type !== "approval") return;
  kyoto.approvals = [
    {
      id: item.id,
      runId: item.runId,
      botId: item.botId,
      sessionId: item.sessionId,
      connectorId: "demo-calendar",
      connectorName: item.connectorName,
      connectorHost: "calendar.example.com",
      toolName: item.toolName,
      arguments: { title: "Hotel check-in", day: "Friday", start: "3:00 PM", place: "Kyoto" },
      argsSummary: "Hotel check-in",
      status: "pending",
      decision: null,
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      resolvedAt: null,
    },
  ];
}

/**
 * A busy moment for `?demo=1&bots=4`: runs on two computers, one of them
 * waiting on the screen lease held by Pip. The other bots stay idle or empty.
 */
export function addBusyDemo(state: AppState, now: number): void {
  const start = (
    botId: string,
    sessionId: string,
    seconds: number,
    action: string,
    machineId: string,
    waitingOnHolder?: { botId: string; sessionId: string },
  ): void => {
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    const machine = state.machines.find((candidate) => candidate.id === machineId);
    const deck = state.decks?.[botId];
    if (!session || !machine || !deck) return;
    const holderBot = waitingOnHolder
      ? state.bots.find((candidate) => candidate.id === waitingOnHolder.botId)
      : undefined;
    const holderSession = waitingOnHolder
      ? state.sessions.find((candidate) => candidate.id === waitingOnHolder.sessionId)
      : undefined;
    const waitingOn =
      waitingOnHolder && holderBot && holderSession
        ? {
            kind: "screen" as const,
            machineId: machine.id,
            machineName: machine.name,
            holderBotId: holderBot.id,
            holderBotName: holderBot.name,
            holderSessionId: holderSession.id,
            holderSessionTitle: holderSession.title,
            sameBot: holderBot.id === botId,
          }
        : null;
    const run: TaskRun = {
      id: `demo-run-${sessionId}`,
      botId,
      sessionId,
      machines: [machineId],
      mode: "screen",
      title: waitingOn ? "Waiting for the screen" : "Working",
      toolLabel: action,
      paused: false,
      startedAt: now - seconds * 1000,
      activeMs: waitingOn ? seconds * 1000 : 0,
      clockStartedAt: waitingOn ? null : now - seconds * 1000,
      action,
      waitingOn,
      computer: { id: machine.id, name: machine.name },
    };
    session.run = run;
    const bot = state.bots.find((candidate) => candidate.id === botId);
    if (bot) {
      bot.run = run;
      if (!waitingOn) {
        machine.screenLease = {
          botId: bot.id,
          botName: bot.name,
          sessionId: session.id,
          sessionTitle: session.title,
          runId: run.id,
          acquiredAt: run.startedAt,
          idleExpiresAt: now + 60_000,
        };
      }
    }
    deck.work.push({
      ...demoWorkItem(state, run),
      ...(waitingOn ? { state: "waiting" as const, waitingOn } : {}),
    });
  };
  start("pip", "weekly-report", 372, "Filling in the report", "office");
  start("sunny", "tokyo", 134, "Comparing flights in Safari", "mbp");
  start("sunny", "passport", 41, "Filling in a form", "office", {
    botId: "pip",
    sessionId: "weekly-report",
  });

  const memories = [
    "Late check-in emails go out in English and Japanese",
    "Keep hotels under $220 a night",
    "Morning brief should fit on one screen",
  ];
  memories.forEach((text, index) => {
    state.decks?.sunny?.learned.push({
      type: "memory",
      id: `demo-memory-${index}`,
      botId: "sunny",
      scope: "bot",
      text,
      at: now - (26 + index * 24) * HOUR,
      sessionId: "kyoto",
      sessionTitle: "Hotel in Kyoto",
    });
  });
}

/**
 * Dev-only Work Phase 1 demo state for `?demo=1&work=1`:
 * - Sunny: workEnabled=true, expanded Inbox (approval + pending secret request),
 *   running + needs_you (Switched) + done Works, Outputs strip, origin-chat result cards.
 * - Pip: workEnabled=true, empty collapsed Inbox bar + full-width Work list with
 *   two stuck Works.
 */
export function addWorkDemo(state: AppState, now: number): void {
  const sunny = state.bots.find((bot) => bot.id === "sunny");
  const pip = state.bots.find((bot) => bot.id === "pip");
  const sunnyDeck = state.decks?.sunny;
  const pipDeck = state.decks?.pip;

  if (sunny && sunnyDeck) {
    sunny.workEnabled = true;
    const batch = demoBatch(now - 20_000, false);
    const text = memoryBatchText(batch.changes);
    const tokyo = state.sessions.find((session) => session.id === "tokyo");
    if (tokyo) {
      tokyo.memoryBatches = [{ batchId: batch.id, text, undone: false, at: batch.createdAt }];
      sunnyDeck.learned.unshift({
        type: "batch",
        id: batch.id,
        botId: "sunny",
        text,
        at: batch.createdAt,
        sessionId: null,
        sessionTitle: null,
      });
      for (const { memory, previous } of batch.changes) {
        for (const item of [memory, previous]) {
          if (!item) continue;
          state.memories.push({
            id: item.id,
            ownerBotId: "sunny",
            text: item.text,
            source: "",
            deleted: item === previous,
            createdAt: item.createdAt,
          });
        }
      }
    }
    const secretRequest: ApiSecretRequest = {
      id: "demo-secret-linear",
      botId: "sunny",
      sessionId: "wt_demo_linear",
      runId: "run_demo_linear",
      purpose: "Need your Linear API key to file the Tokyo trip budget ticket.",
      target: {
        kind: "connector",
        label: "Linear",
        url: "https://mcp.linear.app/mcp",
        origin: "https://mcp.linear.app",
        hostname: "mcp.linear.app",
        verified: true,
        sentAs: "API key · Bearer",
        help: "Linear → Settings → Security & access → Personal API keys.",
      },
      fields: [
        {
          key: "secret",
          label: "Linear API key",
          secret: true,
          optional: false,
          placeholder: "lin_api_…",
        },
      ],
      status: "pending",
      createdAt: now - 20_000,
      expiresAt: now + 24 * HOUR,
      resolvedAt: null,
      testedOk: null,
    };

    sunnyDeck.inbox = [
      {
        type: "secret",
        id: secretRequest.id,
        botId: "sunny",
        sessionId: secretRequest.sessionId,
        sessionTitle: "File travel budget ticket",
        runId: secretRequest.runId,
        createdAt: secretRequest.createdAt,
        request: secretRequest,
      },
      ...sunnyDeck.inbox,
    ];
    state.inboxCounts = { ...state.inboxCounts, sunny: sunnyDeck.inbox.length };

    const sunnyWorks: ApiWorkV2[] = [
      {
        id: "work_demo_audit",
        botId: "sunny",
        title: "Compare nonstop flights & rail pass",
        brief: "Check nonstop SFO→HND fares, compare JR Pass vs single tickets, and summarize the best option.",
        source: "chat",
        originSessionId: "tokyo",
        originRunId: "run_demo_origin_1",
        originCallId: "call_demo_1",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_demo_audit",
        state: "running",
        needs: null,
        whenDone: "continue",
        executor: "codex",
        executorLocked: false,
        targetMachineId: "mbp",
        targetCwd: "/Users/owner/trips",
        currentRunId: "run_demo_w1",
        resultSummary: null,
        resultMessageId: null,
        toolRounds: 6,
        chainDepth: 0,
        reportedAt: null,
        createdAt: now - 3 * MINUTE,
        startedAt: now - 2 * MINUTE - 15_000,
        finishedAt: null,
      },
      {
        id: "work_demo_linear",
        botId: "sunny",
        title: "File travel budget ticket",
        brief: "Create a Linear issue with itemized Tokyo flight and hotel estimates.",
        source: "chat",
        originSessionId: "tokyo",
        originRunId: "run_demo_origin_2",
        originCallId: "call_demo_2",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_demo_linear",
        state: "needs_you",
        needs: "secret",
        whenDone: "card",
        executor: "claude",
        executorLocked: false,
        switchedFrom: "codex",
        targetMachineId: "mbp",
        targetCwd: "/Users/owner/trips",
        currentRunId: "run_demo_w2",
        resultSummary: null,
        resultMessageId: null,
        toolRounds: 3,
        chainDepth: 0,
        reportedAt: null,
        createdAt: now - 5 * MINUTE,
        startedAt: now - 4 * MINUTE,
        finishedAt: null,
      },
      {
        id: "work_demo_hotels",
        botId: "sunny",
        title: "Shortlist Kyoto Station hotels",
        brief: "Find three quiet hotels under $220/night within 10 minutes of Kyoto Station.",
        source: "chat",
        originSessionId: "tokyo",
        originRunId: "run_demo_origin_3",
        originCallId: "call_demo_3",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_demo_hotels",
        state: "done",
        needs: null,
        whenDone: "continue",
        executor: "cloud_pi",
        executorLocked: false,
        targetMachineId: null,
        targetCwd: null,
        currentRunId: null,
        resultSummary: "Shortlisted 3 quiet hotels under $210/night — Hotel The Mitsui Annex is 6 min from Kyoto Station.",
        resultMessageId: null,
        toolRounds: 4,
        chainDepth: 0,
        reportedAt: now - 9 * MINUTE,
        createdAt: now - 14 * MINUTE,
        startedAt: now - 13 * MINUTE,
        finishedAt: now - 9 * MINUTE,
      },
    ];
    sunnyDeck.works = sunnyWorks;

    const demoGuidance: ApiWorkMessage[] = [
      {
        id: "wmsg_demo_1",
        workId: "work_demo_audit",
        author: "owner",
        text: "Prefer evening departures and window seats.",
        ownerMessageId: null,
        mode: "next_step",
        status: "delivered",
        createdAt: now - 90_000,
        deliveredAt: now - 85_000,
      },
    ];
    sunnyDeck.workMessages = { work_demo_audit: demoGuidance };

    state.sessions.push({
      id: "wt_demo_audit",
      botId: "sunny",
      title: "Work: Compare nonstop flights & rail pass",
      kind: "work",
      archivedAt: null,
      lastOpenedAt: now - 60_000,
      draft: "",
      blocked: false,
      loaded: true,
      messages: [
        {
          id: "wt_m1",
          role: "assistant",
          text: "Checked ANA, JAL, and United nonstop fares from SFO to HND. TB 104 is $842 round-trip with evening departure.",
          createdAt: now - 75_000,
        },
        {
          id: "wt_m2",
          role: "assistant",
          text: "Comparing 7-day JR Pass against point-to-point Shinkansen tickets for Tokyo ↔ Kyoto.",
          createdAt: now - 30_000,
        },
      ],
      memoryReceipts: [],
      taskReceipts: [],
    });

    const sunnyOutputs: ApiOutputItem[] = [
      {
        type: "artifact",
        id: "demo-art-1",
        botId: "sunny",
        sessionId: "tokyo",
        sessionTitle: "Tokyo trip",
        messageId: "m-tokyo-1",
        kind: "mermaid",
        title: "Tokyo & Kyoto itinerary map",
        createdAt: now - 18 * MINUTE,
      },
      {
        type: "artifact",
        id: "demo-art-2",
        botId: "sunny",
        sessionId: "kyoto",
        sessionTitle: "Hotel in Kyoto",
        messageId: "m-kyoto-1",
        kind: "html",
        title: "Hotel comparison matrix",
        createdAt: now - 42 * MINUTE,
      },
    ];
    sunnyDeck.outputs = sunnyOutputs;
    sunnyDeck.loaded.works = true;
    sunnyDeck.loaded.outputs = true;

    state.connectors = [
      {
        id: "con_cal",
        name: "Calendar",
        url: "https://calendar.example.com/mcp",
        host: "calendar.example.com",
        authKind: "bearer",
        status: "ready",
        tools: [],
        bots: [{ botId: "sunny", enabled: true, tools: {} }],
        createdAt: now - 48 * HOUR,
        updatedAt: now - HOUR,
      } as never,
      {
        id: "con_mail",
        name: "Mail",
        url: "https://mail.example.com/mcp",
        host: "mail.example.com",
        authKind: "bearer",
        status: "ready",
        tools: [],
        bots: [{ botId: "sunny", enabled: true, tools: {} }],
        createdAt: now - 48 * HOUR,
        updatedAt: now - HOUR,
      } as never,
    ];
  }

  if (pip && pipDeck) {
    pip.workEnabled = true;
    pipDeck.inbox = [];
    state.inboxCounts = { ...state.inboxCounts, pip: 0 };
    pipDeck.works = [
      {
        id: "work_pip_stalled",
        botId: "pip",
        title: "Update the onboarding guide",
        brief: "Rewrite the setup steps for the new installer.",
        source: "chat",
        originSessionId: "weekly-report",
        originRunId: "run_work_pip_stalled",
        originCallId: "call_work_pip_stalled",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_work_pip_stalled",
        state: "running",
        needs: null,
        whenDone: "continue",
        executor: "claude",
        executorLocked: false,
        stalled: { reason: "no_run", since: now - 25 * MINUTE },
        targetMachineId: "office",
        targetCwd: "/workspace/app",
        currentRunId: null,
        resultSummary: null,
        resultMessageId: null,
        toolRounds: 4,
        chainDepth: 0,
        reportedAt: null,
        createdAt: now - 25 * MINUTE - 5 * MINUTE,
        startedAt: now - 25 * MINUTE - 4 * MINUTE,
        finishedAt: null,
      },
      {
        id: "work_pip_question",
        botId: "pip",
        title: "Plan the launch checklist",
        brief: "List what must be ready before launch day.",
        source: "chat",
        originSessionId: "weekly-report",
        originRunId: "run_work_pip_question",
        originCallId: "call_work_pip_question",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_work_pip_question",
        state: "needs_you",
        needs: "question",
        whenDone: "continue",
        executor: "cloud_pi",
        executorLocked: false,
        stalled: { reason: "question", since: now - 30 * HOUR },
        targetMachineId: "office",
        targetCwd: "/workspace/app",
        currentRunId: null,
        resultSummary: null,
        resultMessageId: null,
        toolRounds: 4,
        chainDepth: 0,
        reportedAt: null,
        createdAt: now - 30 * HOUR - 5 * MINUTE,
        startedAt: now - 30 * HOUR - 4 * MINUTE,
        finishedAt: null,
      },
      {
        id: "work_pip_1",
        botId: "pip",
        title: "Audit Q4 release checklist & CI flakes",
        brief: "Inspect CI logs across the last 20 builds and list every flaky test with root cause.",
        source: "chat",
        originSessionId: "weekly-report",
        originRunId: "run_pip_o1",
        originCallId: "call_pip_1",
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_pip_1",
        state: "running",
        needs: null,
        whenDone: "continue",
        executor: "codex",
        executorLocked: false,
        targetMachineId: "office",
        targetCwd: "/workspace/app",
        currentRunId: "run_pip_w1",
        resultSummary: null,
        resultMessageId: null,
        toolRounds: 9,
        chainDepth: 0,
        reportedAt: null,
        createdAt: now - 4 * MINUTE,
        startedAt: now - 3 * MINUTE - 20_000,
        finishedAt: null,
      },
      {
        id: "work_pip_2",
        botId: "pip",
        title: "Generate weekly milestone summary",
        brief: "Compile completed PRs and highlight next week's blockers.",
        source: "schedule",
        originSessionId: "weekly-report",
        originRunId: null,
        originCallId: null,
        originMessageId: null,
        routineId: null,
        occurrenceKey: null,
        threadSessionId: "wt_pip_2",
        state: "done",
        needs: null,
        whenDone: "card",
        executor: "cloud_pi",
        executorLocked: false,
        targetMachineId: null,
        targetCwd: null,
        currentRunId: null,
        resultSummary: "Compiled 18 merged PRs; flagged 2 open migrations for Monday review.",
        resultMessageId: null,
        toolRounds: 3,
        chainDepth: 0,
        reportedAt: now - 16 * MINUTE,
        createdAt: now - 20 * MINUTE,
        startedAt: now - 19 * MINUTE,
        finishedAt: now - 16 * MINUTE,
      },
    ];
    pipDeck.loaded.works = true;
    pipDeck.loaded.outputs = true;
  }
}
