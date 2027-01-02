import { describe, expect, it } from "vitest";
import type { ApiMessageOutcome } from "@tinybots/protocol";
import type { Message } from "@/lib/api";
import {
  hasVisibleAssistantContent,
  isToolCallLimitNotice,
  latestUserMessageIdsByRun,
  runIdsWithVisibleAssistantReply,
  visibleMessageOutcome,
} from "@/lib/chat-outcome";

const TOOL_CALL_NOTICE: ApiMessageOutcome = {
  status: "notice",
  text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
  action: { label: "继续", message: "继续" },
};

const TIME_LIMIT_NOTICE: ApiMessageOutcome = {
  status: "notice",
  text: "这次对话已达到时间上限，任务可能尚未完成。",
  action: { label: "继续", message: "继续" },
};

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: "m1",
    role: "assistant",
    text: "",
    createdAt: 1,
    ...overrides,
  };
}

describe("chat-outcome helpers", () => {
  it("identifies only tool-call-limit notices", () => {
    expect(isToolCallLimitNotice(TOOL_CALL_NOTICE)).toBe(true);
    expect(
      isToolCallLimitNotice({
        status: "notice",
        text: "这次对话已达到工具调用上限（2/2），任务可能尚未完成。",
      }),
    ).toBe(true);
    expect(isToolCallLimitNotice(TIME_LIMIT_NOTICE)).toBe(false);
    expect(isToolCallLimitNotice({ status: "failed", text: TOOL_CALL_NOTICE.text })).toBe(false);
    expect(isToolCallLimitNotice(undefined)).toBe(false);
  });

  it("detects visible assistant content from text, blocks, rich, richFallback, or images", () => {
    expect(hasVisibleAssistantContent(makeMessage({ role: "user", text: "hi" }))).toBe(false);
    expect(hasVisibleAssistantContent(makeMessage({ text: "   \n\t " }))).toBe(false);
    expect(hasVisibleAssistantContent(makeMessage({ text: "reply" }))).toBe(true);
    expect(hasVisibleAssistantContent(makeMessage({ blocks: [] }))).toBe(false);
    expect(
      hasVisibleAssistantContent(
        makeMessage({ blocks: [{ id: "b1", type: "text", markdown: "ok" }] }),
      ),
    ).toBe(true);
    expect(hasVisibleAssistantContent(makeMessage({ rich: { root: "c", elements: {} } }))).toBe(true);
    expect(
      hasVisibleAssistantContent(
        makeMessage({ richFallback: { reason: "invalid_spec", raw: "{}" } }),
      ),
    ).toBe(true);
    expect(
      hasVisibleAssistantContent(
        makeMessage({
          images: [
            {
              id: "img1",
              mimeType: "image/png",
              width: 100,
              height: 100,
              source: "computer",
              sourceLabel: "Mac",
              createdAt: 1,
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("collects runIds from stored messages and active live stream state", () => {
    const runIds = runIdsWithVisibleAssistantReply({
      messages: [
        makeMessage({ id: "u1", role: "user", text: "prompt", runId: "r_user_only" }),
        makeMessage({ id: "a1", role: "assistant", text: "   ", runId: "r_blank" }),
        makeMessage({ id: "a2", role: "assistant", text: "done", runId: "r_text" }),
      ],
      streamRunId: "r_stream",
      streamText: "streaming...",
    });
    expect([...runIds].sort()).toEqual(["r_stream", "r_text"]);

    const specRunIds = runIdsWithVisibleAssistantReply({
      messages: [],
      streamRunId: "r_spec",
      streamSpec: { text: "{}", done: false },
    });
    expect([...specRunIds]).toEqual(["r_spec"]);

    const imageRunIds = runIdsWithVisibleAssistantReply({
      messages: [],
      liveImages: [
        {
          id: "img1",
          mimeType: "image/png",
          width: 100,
          height: 100,
          source: "computer",
          sourceLabel: "Mac",
          createdAt: 1,
          runId: "r_img",
        },
      ],
    });
    expect([...imageRunIds]).toEqual(["r_img"]);
  });

  it("hides only tool-call notices for user messages whose run has a visible reply", () => {
    const visibleRuns = new Set(["r_with_reply"]);

    const hidden = visibleMessageOutcome(
      makeMessage({ role: "user", text: "go", runId: "r_with_reply", outcome: TOOL_CALL_NOTICE }),
      visibleRuns,
    );
    expect(hidden).toBeUndefined();

    // Cached preview (action stripped) is also hidden when reply exists.
    const hiddenCached = visibleMessageOutcome(
      makeMessage({
        role: "user",
        text: "go",
        runId: "r_with_reply",
        outcome: { status: "notice", text: TOOL_CALL_NOTICE.text },
      }),
      visibleRuns,
    );
    expect(hiddenCached).toBeUndefined();

    // Empty-reply tool-call notice stays visible.
    const keptEmpty = visibleMessageOutcome(
      makeMessage({ role: "user", text: "go", runId: "r_empty", outcome: TOOL_CALL_NOTICE }),
      visibleRuns,
    );
    expect(keptEmpty).toEqual(TOOL_CALL_NOTICE);

    // Time-limit notice stays visible even when the run has a visible reply.
    const keptTime = visibleMessageOutcome(
      makeMessage({ role: "user", text: "go", runId: "r_with_reply", outcome: TIME_LIMIT_NOTICE }),
      visibleRuns,
    );
    expect(keptTime).toEqual(TIME_LIMIT_NOTICE);
  });

  it("maps each run to its latest user message and hides earlier batch tool-call notices", () => {
    const messages: Message[] = [
      makeMessage({ id: "u1", role: "user", text: "first", runId: "r_batch", outcome: TOOL_CALL_NOTICE }),
      makeMessage({ id: "u2", role: "user", text: "second", runId: "r_batch", outcome: TOOL_CALL_NOTICE }),
      makeMessage({ id: "a1", role: "assistant", text: "other", runId: "r_other" }),
      makeMessage({ id: "u3", role: "user", text: "single", runId: "r_single", outcome: TOOL_CALL_NOTICE }),
      makeMessage({ id: "u_no_run", role: "user", text: "orphan" }),
    ];
    const latest = latestUserMessageIdsByRun(messages);
    expect([...latest.entries()]).toEqual([
      ["r_batch", "u2"],
      ["r_single", "u3"],
    ]);

    const emptyVisibleRuns = new Set<string>();
    expect(visibleMessageOutcome(messages[0]!, emptyVisibleRuns, latest.get("r_batch"))).toBeUndefined();
    expect(visibleMessageOutcome(messages[1]!, emptyVisibleRuns, latest.get("r_batch"))).toEqual(
      TOOL_CALL_NOTICE,
    );
    // Time-limit notices remain visible on earlier batch messages.
    expect(
      visibleMessageOutcome(
        makeMessage({ id: "u1", role: "user", text: "first", runId: "r_batch", outcome: TIME_LIMIT_NOTICE }),
        emptyVisibleRuns,
        latest.get("r_batch"),
      ),
    ).toEqual(TIME_LIMIT_NOTICE);
  });
});
