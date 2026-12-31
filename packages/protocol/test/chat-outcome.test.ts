import { expect, it } from "vitest";
import type { ApiEvent, ApiMessage } from "../src/api";

it("carries the same continuation on a normal finish and its stored user message", () => {
  const message: ApiMessage = {
    id: "user", sessionId: "session", runId: "turn", role: "user", text: "Read", createdAt: 1,
    outcome: { status: "notice", text: "Time limit reached", action: { label: "继续", message: "继续" } },
  };
  const event: ApiEvent = {
    type: "run.finished", seq: 1, at: 2, botId: "bot", sessionId: message.sessionId,
    runId: "turn", status: "done", outcome: message.outcome!,
  };
  expect(JSON.parse(JSON.stringify(event)).outcome).toEqual(message.outcome);
  expect(event).not.toHaveProperty("message");
});
