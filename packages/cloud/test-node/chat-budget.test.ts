import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { it, expect } from "vitest";
import { createToolRegistry, type ToolDeps } from "../src/bot/tools";
import {
  admitRound, beginBudgetRequest, finishBudgetAnswer, expireGeneration, rememberHandoff, advanceBudget, createMainChatBudgetState, endBudgetRound, nextBudgetWake,
  restoreExternalHistory, syncBudgetClock, FINISH_GRACE_MS,
  DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS, formatBudgetExhaustedHint, formatToolCallBudgetNote, normalizeBudgetState,
} from "../src/work/budget";

it("admits one assistant round atomically and terminates after the last sibling in Pi", async () => {
  const model = { provider: "test", modelId: "test" };
  const fake = fauxProvider({ provider: "test", models: [{
    id: "test", name: "Test", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000,
  }] });
  const models = createModels();
  models.setProvider(fake.provider);
  const registry = createRegistry();
  let requests = 0;
  const completed: string[] = [];
  const tools = createToolRegistry({
    budgetRequest: () => { requests++; },
    budgetResponse: (_, calls) => expect(calls.map(call => call.id)).toEqual(["a", "b"]),
    budgetBeforeTool: () => "Budget exhausted",
    budgetAfterTool: (_, id) => {
      completed.push(id);
      return "Budget exhausted";
    },
    budgetAfterRound: () => true,
  } as Partial<ToolDeps> as ToolDeps);
  registry.install(tools.extension);
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, { agent: { model } });
    fake.setResponses([fauxAssistantMessage(["a","b"].map(id => fauxToolCall("current_time", {}, { id })), {
      stopReason: "toolUse",
    })]);
    const submitted = await root.submit({ type: "input", content: "Time?" }, context);
    expect(await submitted.wait(context)).toMatchObject({ status: "done" });
    expect(requests).toBe(1);
    expect(completed.sort()).toEqual(["a", "b"]);
    const transcript = await root.context(context);
    const results = transcript.messages.filter(message => message.role === "toolResult");
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).toMatchObject({ isError: true, content: expect.arrayContaining([{ type: "text", text: "Budget exhausted" }]) });
    }
  } finally {
    await harness.close(context);
  }
});

it("restores overlapping calls at every boundary including a long admitted sibling", () => {
  const state = createMainChatBudgetState();
  admitRound(state, [{ name: "run", id: "a" }, { name: "run", id: "b" }], () => true);
  state.external.push("a");
  syncBudgetClock(state, 0, false);
  advanceBudget(state, 20_000);
  expect(state.exhaustedAt).toBe(20_000);
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  const recovered = JSON.parse(JSON.stringify(state)) as typeof state;
  recovered.external.push("b");
  advanceBudget(recovered, 95_000);
  expect(recovered.externalMs).toBe(95_000);
  expect(recovered.deadline).toBeNull();
  expect(recovered.admitted).toEqual(["a", "b"]);
  recovered.external = [];
  endBudgetRound(recovered);
  expect(recovered.deadline).toBeNull();
  expect(recovered.outcome).toBeNull();
  expect(nextBudgetWake(recovered, 20_000, 60_000)).toBeNull();
  // Exhaustion during tools waits for the one wrap-up request, with no deadline.
  beginBudgetRequest(recovered);
  expect(recovered.wrapRequested).toBe(true);
  expect(recovered.deadline).toBeNull();
  admitRound(recovered, [{ id:"c", name:"run" }, { id:"d", name:"start_work" }], name => name === "run");
  expect(recovered.refused).toEqual(["c"]);
  expect(recovered.admitted).toContain("d");
  endBudgetRound(recovered);
  expect(recovered.outcome).toBe("wrapped");
});

it("charges moving siblings and screen waits, excludes manual pause and owner waits", () => {
  const state = createMainChatBudgetState();
  state.running = ["approval", "screen"];
  state.external = [...state.running];
  state.waiting = ["approval"];
  syncBudgetClock(state, 0, false);
  advanceBudget(state, 5000);
  state.running = ["approval"];
  state.external = ["approval"];
  syncBudgetClock(state, 5000, false);
  advanceBudget(state, 125_000);
  expect(state.activeMs).toBe(5000);
  state.waiting = [];
  syncBudgetClock(state, 125_000, true);
  advanceBudget(state, 225_000);
  syncBudgetClock(state, 225_000, false);
  expect(nextBudgetWake(state, 20_000, 60_000)).toBe(240_000);
  advanceBudget(state, 240_000);
  expect(state.externalMs).toBe(20_000);
});

it("uses absolute model deadlines across reload, pause and streaming with no token resets", () => {
  const state = createMainChatBudgetState(500);
  advanceBudget(state, 60_499);
  expect(state.reason).toBeNull();
  advanceBudget(state, 61_000);
  expect(state.deadline).toBe(60_500 + FINISH_GRACE_MS);
  const recovered = JSON.parse(JSON.stringify(state)) as typeof state;
  advanceBudget(recovered, 63_000);
  syncBudgetClock(recovered, 63_000, true);
  expect(nextBudgetWake(recovered, 20_000, 60_000)).toBeNull();
  syncBudgetClock(recovered, 100_000, false);
  advanceBudget(recovered, 110_000);
  expect(recovered.deadline).toBe(112_500);
});

it("reconstructs completed and open calls, merging overlaps after eviction", () => {
  const state = createMainChatBudgetState();
  state.activeMs = 51_000;
  restoreExternalHistory(state, [
    { call_id: "a", status: "started", created_at: 1_000 },
    { call_id: "b", status: "started", created_at: 5_000 },
    { call_id: "a", status: "finished", created_at: 8_000 },
    { call_id: "b", status: "error", created_at: 13_000 },
    { call_id: "c", status: "started", created_at: 42_000 },
  ], 50_000);
  advanceBudget(state, 50_000);
  expect(state.externalMs).toBe(20_000);
  expect(state.exhaustedAt).toBe(50_000);
  expect(state.admitted).toContain("c");
});

it("hands off only after exhaustion and lets every admitted sibling settle", () => {
  const state = createMainChatBudgetState();
  admitRound(state, [{ id: "pre", name: "start_work" }], () => false);
  rememberHandoff(state, ["existing"], 1);
  endBudgetRound(state);
  expect(state.handoffAt).toBeNull();
  expect(state.outcome).toBeNull();
  beginBudgetRequest(state);
  admitRound(state, [{ id: "worker", name: "start_work" }, { id: "job", name: "run" }], () => true);
  advanceBudget(state, 60_000);
  rememberHandoff(state, ["existing", "next"], 60_001);
  expect(state.handoffAt).toBe(60_001);
  expect(expireGeneration(state, 180_000)).toBe(false);
  endBudgetRound(state);
  expect(state.outcome).toBe("handoff");
});

it.each([false, true])("wraps an ordinary answer at its finish deadline once, existing Work %s", hasWork => {
  const state = createMainChatBudgetState();
  if (hasWork) rememberHandoff(state, ["existing"], 0);
  advanceBudget(state, 61_000);
  expect(expireGeneration(state, 74_999)).toBe(false);
  expect(expireGeneration(state, 75_000)).toBe(true);
  expect(expireGeneration(state, 75_001)).toBe(false);
  expect(state.outcome).toBe(hasWork ? "handoff" : "wrapped");
});

it("replays admission across checkpoints and never buys a second wrap request", () => {
  const state = createMainChatBudgetState();
  const calls = [{ name: "run", id: "a" }];
  admitRound(state, calls, () => true);
  advanceBudget(state, 70_000);
  admitRound(state, calls, () => true);
  expect(state.round).toBe(1);
  expect(state.refused).toEqual([]);
  endBudgetRound(state);
  expect(state.deadline).toBeNull();
  beginBudgetRequest(state);
  expect(state.wrapRequested).toBe(true);
  expect(state.deadline).toBeNull();
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  expect(expireGeneration(state, 900_000)).toBe(false);
  expect(state.outcome).toBeNull();
  const serialized = structuredClone(state);
  admitRound(serialized, [{ id: "lookup", name: "current_time" }], () => false);
  expect(expireGeneration(serialized, 90_000)).toBe(false);
  endBudgetRound(serialized);
  expect(serialized.outcome).toBe("wrapped");
});

it("gives a response that already used grace no new timer while tools finish", () => {
  const state = createMainChatBudgetState();
  advanceBudget(state, 60_100);
  const deadline = state.deadline;
  admitRound(state, [{ id: "internal", name: "current_time" }], () => false);
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  expect(expireGeneration(state, 500_000)).toBe(false);
  endBudgetRound(state);
  expect(state.deadline).toBe(deadline);
  expect(state.outcome).toBe("wrapped");
});

it("allows one ordinary request after a quick successful pre-limit handoff", () => {
  const state = createMainChatBudgetState();
  admitRound(state, [{ id: "work", name: "start_work" }], () => false);
  rememberHandoff(state, ["started"], 1);
  endBudgetRound(state);
  expect(state.outcome).toBeNull();
  beginBudgetRequest(state);
  advanceBudget(state, 60_001);
  expect(state.handoffAt).toBeNull();
  expect(state.deadline).toBe(75_000);
  expect(expireGeneration(state, 75_000)).toBe(true);
  expect(state.outcome).toBe("handoff");
});

it("excludes a lone owner card, then resumes its admitted external call", () => {
  const state = createMainChatBudgetState();
  admitRound(state, [{ id: "review", name: "connector_call" }], () => true);
  state.external = ["review"];
  syncBudgetClock(state, 0, false);
  advanceBudget(state, 19_999);
  state.waiting = ["review"];
  syncBudgetClock(state, 19_999, false);
  const restored = structuredClone(state);
  advanceBudget(restored, 999_999);
  expect(restored.exhaustedAt).toBeNull();
  restored.waiting = [];
  syncBudgetClock(restored, 999_999, false);
  advanceBudget(restored, 1_000_000);
  expect(restored.reason).toBe("external20s");
  expect(restored.admitted).toContain("review");
  expect(restored.externalMs).toBe(20_000);
});

it("only grants the generation already in progress when it reaches the limit", () => {
  const state = createMainChatBudgetState();
  advanceBudget(state, 60_000);
  const firstDeadline = state.deadline;
  admitRound(state, [{ id: "new", name: "run" }], () => true);
  expect(state.refused).toEqual(["new"]);
  endBudgetRound(state);
  expect(state.outcome).toBe("wrapped");
  expect(state.deadline).toBe(firstDeadline);
});

it("distinguishes a normal answer finishing in grace from the one wrap request", () => {
  const streaming = createMainChatBudgetState();
  advanceBudget(streaming, 60_001);
  finishBudgetAnswer(streaming);
  expect(streaming.outcome).toBeNull();
  expect(nextBudgetWake(streaming, 20_000, 60_000)).toBeNull();
  const exhausted = createMainChatBudgetState();
  admitRound(exhausted, [{ id: "held", name: "current_time" }], () => false);
  advanceBudget(exhausted, 60_001);
  endBudgetRound(exhausted);
  beginBudgetRequest(exhausted);
  finishBudgetAnswer(exhausted);
  expect(exhausted.outcome).toBe("wrapped");
});

it("gives the wrap-up request no deadline and lets it finish with text after any delay", () => {
  const state = createMainChatBudgetState();
  admitRound(state, [{ id: "slow", name: "run" }], () => true);
  state.external.push("slow");
  syncBudgetClock(state, 0, false);
  advanceBudget(state, 20_000);
  expect(state.reason).toBe("external20s");
  expect(state.exhaustedAt).toBe(20_000);
  expect(state.deadline).toBeNull();
  endBudgetRound(state);
  expect(state.phase).toBe("between");
  expect(state.outcome).toBeNull();
  expect(state.deadline).toBeNull();
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  beginBudgetRequest(state);
  expect(state.wrapRequested).toBe(true);
  expect(state.phase).toBe("model");
  // Far beyond the old 15s grace there is no watchdog wake and no expiry.
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  for (const at of [20_001, 35_000, 500_000]) {
    advanceBudget(state, at);
    expect(state.deadline).toBeNull();
    expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
    expect(expireGeneration(state, at)).toBe(false);
    expect(state.outcome).toBeNull();
  }
  finishBudgetAnswer(state);
  expect(state.outcome).toBe("wrapped");
});

it("lets the unlimited wrap-up request hand off via start_work while refusing restricted tools", () => {
  const state = createMainChatBudgetState(0, 1);
  admitRound(state, [{ id: "c1", name: "fs_read" }], name => name === "fs_read", 0);
  expect(state.reason).toBe("toolCalls");
  expect(state.exhaustedAt).toBe(0);
  expect(state.deadline).toBeNull();
  endBudgetRound(state);
  expect(state.outcome).toBeNull();
  beginBudgetRequest(state);
  expect(state.wrapRequested).toBe(true);
  expect(state.deadline).toBeNull();
  advanceBudget(state, 500_000);
  expect(expireGeneration(state, 500_000)).toBe(false);
  expect(nextBudgetWake(state, 20_000, 60_000)).toBeNull();
  const gated = (name: string) => name === "fs_read" || name === "ask_owner_first";
  admitRound(state, [
    { id: "c2", name: "fs_read" },
    { id: "ask", name: "ask_owner_first" },
    { id: "sw", name: "start_work" },
  ], gated, 500_001);
  expect(state.refused).toEqual(["c2", "ask"]);
  expect(state.admitted).toContain("sw");
  expect(state.toolCallsUsed).toBe(1);
  rememberHandoff(state, ["work_1"], 500_002);
  endBudgetRound(state);
  expect(state.outcome).toBe("handoff");
});

it("clears a legacy persisted wrap deadline but keeps one for an ordinary in-flight answer", () => {
  const legacyWrap = {
    ...createMainChatBudgetState(),
    exhaustedAt: 60_000,
    phase: "model" as const,
    wrapRequested: true,
    deadline: 75_000,
    remainingGrace: 10_000,
  };
  normalizeBudgetState(legacyWrap);
  expect(legacyWrap.deadline).toBeNull();
  expect(legacyWrap.remainingGrace).toBeNull();
  expect(nextBudgetWake(legacyWrap, 20_000, 60_000)).toBeNull();
  expect(expireGeneration(legacyWrap, 75_000)).toBe(false);
  const legacyAnswer = {
    ...createMainChatBudgetState(),
    exhaustedAt: 60_000,
    phase: "model" as const,
    deadline: 75_000,
  };
  normalizeBudgetState(legacyAnswer);
  expect(legacyAnswer.deadline).toBe(75_000);
  expect(nextBudgetWake(legacyAnswer, 20_000, 60_000)).toBe(75_000);
  expect(expireGeneration(legacyAnswer, 75_000)).toBe(true);
});

it("enforces the small main-chat tool-call budget with running awareness and strict two-option exit", () => {
  const state = createMainChatBudgetState(0, DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS);
  expect(state.maxToolCalls).toBe(5);
  for (let i = 1; i <= 4; i++) {
    beginBudgetRequest(state);
    admitRound(state, [{ id: `c_${i}`, name: "fs_read" }], (name) => name === "fs_read", i * 10);
    expect(state.toolCallsUsed).toBe(i);
    expect(state.exhaustedAt).toBeNull();
    const note = formatToolCallBudgetNote(state)!;
    expect(note).toContain(`${i}/5`);
    if (i === 4) expect(note).toContain("Only 1 tool call remains");
    endBudgetRound(state);
  }
  // 5th gated call is admitted and exhausts the tool-call budget.
  beginBudgetRequest(state);
  admitRound(state, [{ id: "c_5", name: "fs_read" }], (name) => name === "fs_read", 50);
  expect(state.toolCallsUsed).toBe(5);
  expect(state.reason).toBe("toolCalls");
  expect(state.exhaustedAt).toBe(50);
  expect(state.refused).toEqual([]);
  const exhaustedNote = formatToolCallBudgetNote(state)!;
  expect(exhaustedNote).toContain("5/5 tool calls used");
  expect(exhaustedNote).toContain("EXACTLY ONE");
  expect(exhaustedNote).toContain("ONE final wrap-up message");
  expect(exhaustedNote).toContain("start_work");
  expect(exhaustedNote).not.toMatch(/finish briefly or/i);
  endBudgetRound(state);

  // Next request is the single wrap request: gated calls refused, start_work still admitted.
  beginBudgetRequest(state);
  expect(state.wrapRequested).toBe(true);
  admitRound(
    state,
    [{ id: "c_6", name: "fs_read" }, { id: "sw", name: "start_work" }],
    (name) => name === "fs_read",
    60,
  );
  expect(state.refused).toEqual(["c_6"]);
  expect(state.admitted).toContain("sw");
  expect(state.admitted).not.toContain("c_6");
  expect(state.toolCallsUsed).toBe(5);
  rememberHandoff(state, ["work_1"], 65);
  endBudgetRound(state);
  expect(state.outcome).toBe("handoff");

  // Replaying an identical round is idempotent.
  const replay = createMainChatBudgetState(0, 5);
  admitRound(replay, [{ id: "dup", name: "fs_read" }], () => true, 10);
  admitRound(replay, [{ id: "dup", name: "fs_read" }], () => true, 11);
  expect(replay.toolCallsUsed).toBe(1);
});

it("keeps tool-call budget wording strict across all exhaustion reasons and backfills legacy state", () => {
  for (const reason of ["toolCalls", "external20s", "active60s", null] as const) {
    const text = formatBudgetExhaustedHint(reason, { used: 5, limit: 5 });
    expect(text).toContain("EXACTLY ONE");
    expect(text).toContain("1. Reply to the user with ONE final wrap-up message (no more tool calls).");
    expect(text).toContain("2. Call start_work to hand off the unfinished work to a background Worker.");
    expect(text).toContain("do NOT end silently without a reply.");
  }
  const legacy = {
    ...createMainChatBudgetState(0),
  } as Record<string, unknown>;
  delete legacy.toolCallsUsed;
  delete legacy.maxToolCalls;
  delete legacy.countedToolCalls;
  delete legacy.notedToolCalls;
  const normalized = normalizeBudgetState(legacy as unknown as ReturnType<typeof createMainChatBudgetState>);
  expect(normalized.toolCallsUsed).toBe(0);
  expect(normalized.maxToolCalls).toBe(DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS);
  expect(normalized.countedToolCalls).toEqual([]);
  expect(normalized.notedToolCalls).toEqual([]);
  // JSON round-trip preserves uncapped mode (null, never Infinity).
  const uncapped = createMainChatBudgetState(0, null);
  const restored = JSON.parse(JSON.stringify(uncapped)) as ReturnType<typeof createMainChatBudgetState>;
  expect(restored.maxToolCalls).toBeNull();
  for (let i = 0; i < 10; i++) {
    admitRound(restored, [{ id: `u_${i}`, name: "fs_read" }], () => true, i * 10);
    endBudgetRound(restored);
  }
  expect(restored.exhaustedAt).toBeNull();
  expect(restored.toolCallsUsed).toBe(10);
});
