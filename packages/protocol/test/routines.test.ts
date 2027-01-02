import { describe, expect, it } from "vitest";
import {
  API_ROUTINE_RUN_INS,
  DEFAULT_ROUTINE_RUN_IN,
  routineRunIn,
  type ApiRoutineRunIn,
} from "../src/routines";

describe("routine protocol helpers", () => {
  it("defaults new routines to origin-chat via DEFAULT_ROUTINE_RUN_IN", () => {
    const defaultRunIn: ApiRoutineRunIn = DEFAULT_ROUTINE_RUN_IN;
    expect(defaultRunIn).toBe("origin-chat");
    expect(API_ROUTINE_RUN_INS).toContain(defaultRunIn);
  });

  it("normalizes missing or legacy runIn values to own-chat", () => {
    expect(API_ROUTINE_RUN_INS).toEqual(["own-chat", "origin-chat"]);
    expect(routineRunIn(undefined)).toBe("own-chat");
    expect(routineRunIn(null)).toBe("own-chat");
    expect(routineRunIn({})).toBe("own-chat");
    expect(routineRunIn({ runIn: null })).toBe("own-chat");
    expect(routineRunIn({ runIn: "own-chat" })).toBe("own-chat");
    expect(routineRunIn({ runIn: "origin-chat" })).toBe("origin-chat");
  });
});
