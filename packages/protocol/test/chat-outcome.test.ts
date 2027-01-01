import { expect, it } from "vitest";
import type { ApiEvent, ApiMessage, ApiMessageOutcome } from "../src/api";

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

it("tells a user interrupt apart from an unexpected stop on the stored message and event", () => {
  const interrupted: ApiMessageOutcome = {
    status: "interrupted", text: "Interrupted by you.", by: "user",
  };
  const unexpected: ApiMessageOutcome = { status: "stopped", text: "Stopped before an answer." };
  const message: ApiMessage = {
    id: "user", sessionId: "session", runId: "turn", role: "user", text: "Read", createdAt: 1,
    outcome: interrupted,
  };
  const event: ApiEvent = {
    type: "run.finished", seq: 1, at: 2, botId: "bot", sessionId: message.sessionId,
    runId: "turn", status: "stopped", text: interrupted.text, outcome: interrupted,
  };
  expect(JSON.parse(JSON.stringify(message)).outcome).toEqual(interrupted);
  expect(JSON.parse(JSON.stringify(event)).outcome).toEqual(interrupted);
  expect(unexpected).not.toHaveProperty("by");
});

