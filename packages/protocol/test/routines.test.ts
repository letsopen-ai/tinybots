import { describe, expect, it } from "vitest";
import { API_ROUTINE_RUN_INS, routineRunIn } from "../src/routines";

describe("routine protocol helpers", () => {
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
