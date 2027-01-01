import { expect, it } from "vitest";
import type { ApiEvent, ApiMessage, ApiMessageOutcome, ApiRun, ApiToolUse } from "../src/api";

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

it("carries toolUse on active runs, tool events, finished events, and assistant replies", () => {
  const toolUse: ApiToolUse = { used: 3, limit: 5 };
  const run: ApiRun = {
    id: "run_1", botId: "bot", sessionId: "s", sessionTitle: "Chat",
    sourceSessionId: "s", sourceSessionTitle: "Chat", status: "running",
    startedAt: 1, updatedAt: 2, toolUse,
  };
  const toolEvent: ApiEvent = {
    type: "run.tool", seq: 1, at: 2, botId: "bot", sessionId: "s",
    runId: "run_1", toolName: "fs_read", status: "started", toolUse,
  };
  const reply: ApiMessage = {
    id: "asst_1", sessionId: "s", runId: "run_1", role: "assistant",
    text: "Done.", toolUse, createdAt: 3,
  };
  const finishedEvent: ApiEvent = {
    type: "run.finished", seq: 2, at: 3, botId: "bot", sessionId: "s",
    runId: "run_1", status: "done", text: "Done.", toolUse, message: reply,
  };
  expect(JSON.parse(JSON.stringify(run)).toolUse).toEqual(toolUse);
  expect(JSON.parse(JSON.stringify(toolEvent)).toolUse).toEqual(toolUse);
  expect(JSON.parse(JSON.stringify(reply)).toolUse).toEqual(toolUse);
  expect(JSON.parse(JSON.stringify(finishedEvent)).toolUse).toEqual(toolUse);
});
