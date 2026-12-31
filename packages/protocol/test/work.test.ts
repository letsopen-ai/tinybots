import { describe, expect, it } from "vitest";
import { WORK_STATES, isWorkRunning } from "../src";

describe("isWorkRunning", () => {
  it("is true only for an actively running Work that has not stalled", () => {
    expect(isWorkRunning({ state: "running" })).toBe(true);
    expect(isWorkRunning({ state: "running", stalled: { reason: "no_run", since: 1 } })).toBe(false);
    for (const state of WORK_STATES) {
      if (state === "running") continue;
      expect(isWorkRunning({ state }), state).toBe(false);
    }
  });
});
