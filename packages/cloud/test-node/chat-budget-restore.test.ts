import { describe, expect, it } from "vitest";
import {
  FINISH_GRACE_MS,
  advanceBudget,
  createMainChatBudgetState,
  nextBudgetWake,
  restoreExternalHistory,
  syncBudgetClock,
} from "../src/work/budget";

describe("main-chat budget legacy reconstruction", () => {
  it("exhausts from completed external rows even when no external call is open", () => {
    const state = createMainChatBudgetState();
    state.activeMs = 30_000;
    restoreExternalHistory(
      state,
      [
        { call_id: "old", status: "started", created_at: 1_000 },
        { call_id: "old", status: "finished", created_at: 25_000 },
      ],
      30_000,
    );
    expect(state.externalMs).toBe(24_000);
    expect(nextBudgetWake(state, 20_000, 60_000)).toBe(30_000);
    advanceBudget(state, 30_000, 20_000, 60_000);
    expect(state.reason).toBe("external20s");
    expect(state.exhaustedAt).toBe(30_000);
    expect(state.deadline).toBe(30_000 + FINISH_GRACE_MS);
  });

  it("merges overlapping completed and open external rows without clamping screen waits", () => {
    const state = createMainChatBudgetState();
    state.activeMs = 18_000;
    restoreExternalHistory(
      state,
      [
        { call_id: "a", status: "started", created_at: 1_000 },
        { call_id: "b", status: "started", created_at: 4_000 },
        { call_id: "a", status: "finished", created_at: 9_000 },
        { call_id: "c", status: "started", created_at: 12_000 },
        { call_id: "b", status: "error", created_at: 15_000 },
      ],
      22_000,
    );
    // The chain a (1..9), b (4..15), c (12..open) covers 1s onward as one union.
    expect(state.externalMs).toBe(0);
    expect(state.externalSince).toBe(1_000);
    advanceBudget(state, 22_000, 20_000, 60_000);
    expect(state.externalMs).toBe(21_000);
    expect(state.reason).toBe("external20s");
    expect(state.exhaustedAt).toBe(21_000);
  });

  it("does not preempt a restored owner wait, then resumes the active clock", () => {
    const state = createMainChatBudgetState(1_000);
    state.activeMs = 59_000;
    state.phase = "model";
    state.running = ["approval"];
    state.waiting = ["approval"];
    syncBudgetClock(state, 1_000, false);
    advanceBudget(state, 50_000, 20_000, 60_000);
    expect(state.exhaustedAt).toBeNull();
    state.waiting = [];
    syncBudgetClock(state, 50_000, false);
    advanceBudget(state, 51_000, 20_000, 60_000);
    expect(state.reason).toBe("active60s");
    expect(state.exhaustedAt).toBe(51_000);
    expect(state.deadline).toBe(51_000 + FINISH_GRACE_MS);
  });
});
