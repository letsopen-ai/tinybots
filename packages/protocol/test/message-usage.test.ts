import { expect, it } from "vitest";
import {
  messageUsageTotalTokens,
  type ApiEvent,
  type ApiMessage,
  type ApiMessageUsage,
} from "../src/api";

it("carries per-reply usage on stored messages and run.finished events", () => {
  const usage: ApiMessageUsage = {
    inputTokens: 900,
    outputTokens: 300,
    cachedTokens: 200,
    totalTokens: 1400,
    durationMs: 4200,
    activeMs: 3900,
  };
  const reply: ApiMessage = {
    id: "asst_1",
    sessionId: "s",
    runId: "run_1",
    role: "assistant",
    text: "Done.",
    usage,
    createdAt: 3,
  };
  const finishedEvent: ApiEvent = {
    type: "run.finished",
    seq: 2,
    at: 3,
    botId: "bot",
    sessionId: "s",
    runId: "run_1",
    status: "done",
    text: "Done.",
    message: reply,
  };
  expect(JSON.parse(JSON.stringify(reply)).usage).toEqual(usage);
  expect(JSON.parse(JSON.stringify(finishedEvent)).message.usage).toEqual(usage);
});

it("lets either figure be missing for older Workers and old runs", () => {
  const durationOnly: ApiMessageUsage = { durationMs: 1200 };
  const tokensOnly: ApiMessageUsage = { inputTokens: 80, outputTokens: 20 };
  expect(messageUsageTotalTokens(durationOnly)).toBe(0);
  expect(messageUsageTotalTokens(tokensOnly)).toBe(100);
});

it("sums reported input, output and cached tokens without inventing any", () => {
  expect(messageUsageTotalTokens(undefined)).toBe(0);
  expect(messageUsageTotalTokens({})).toBe(0);
  expect(messageUsageTotalTokens({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 })).toBe(0);
  expect(messageUsageTotalTokens({ inputTokens: 900, outputTokens: 300, cachedTokens: 200 })).toBe(1400);
  // An explicit total wins when it is larger; malformed values never subtract.
  expect(messageUsageTotalTokens({ totalTokens: 1500, inputTokens: 900 })).toBe(1500);
  expect(messageUsageTotalTokens({ totalTokens: 100, inputTokens: 900, cachedTokens: 200 })).toBe(1100);
  expect(messageUsageTotalTokens({ inputTokens: -5, outputTokens: Number.NaN, cachedTokens: 12.9 })).toBe(12);
});
