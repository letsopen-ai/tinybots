import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  HISTORY_PAGE_DEFAULT,
  type ApiEvent,
  type ApiMemory,
  type ApiMessage,
} from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer, serverWithBot } from "./fake-live";

vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/browser")>()),
  startAuthentication: vi.fn(async () => ({ id: "credential-id" })),
}));

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: memoryStorage() });
  stores.push(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

async function waitReady(): Promise<void> {
  await screen.findByRole("button", { name: "App settings" });
}

function memory(id: string, text: string, extra: Partial<ApiMemory> = {}): ApiMemory {
  return {
    id,
    botId: "bot_1",
    scope: "bot",
    kind: "convention",
    text,
    sourceSessionId: "sess_1",
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function message(
  id: string,
  role: ApiMessage["role"],
  text: string,
  createdAt: number,
  runId?: string,
): ApiMessage {
  return {
    id,
    sessionId: "sess_1",
    role,
    text,
    createdAt,
    ...(runId ? { runId } : {}),
  };
}

function memoryChanged(
  event: Omit<Extract<ApiEvent, { type: "memory.changed" }>, "type" | "seq" | "botId" | "at"> & {
    at?: number;
  },
) {
  return { type: "memory.changed" as const, ...event };
}

/** The entry element a receipt is currently rendered inside, or null for a footer row. */
function receiptEntry(text: RegExp): HTMLElement | null {
  const strip = screen.queryByText(text)?.closest(".saved") as HTMLElement | null;
  return (strip?.closest(".entry") as HTMLElement | null) ?? null;
}

function turn(
  index: number,
  options: { userId?: string; runId?: string } = {},
): [ApiMessage, ApiMessage] {
  const base = 100 + index * 20;
  const runId = options.runId ?? `run_${index}`;
  const userId = options.userId ?? `u_${index}`;
  return [
    message(userId, "user", `Question ${index}`, base, runId),
    message(`a_${index}`, "assistant", `Answer ${index}`, base + 5, runId),
  ];
}

function longChat(turns: number): ApiMessage[] {
  return Array.from({ length: turns }, (_, index) => turn(index)).flat();
}

describe("memory receipt placement in the chat", () => {
  it("anchors a live memory_save receipt under the user message that started its run", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const saved = memory("mem_live", "Prefers window seats.");
    server.memories.push(saved);
    const { store } = renderLive(server);
    await waitReady();

    act(() => store.sendMessage("Remember that I prefer window seats.", session.id));
    await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
    const run = server.activeRuns.get(session.id)!;
    const userMessage = server.messages.get(session.id)!.find((item) => item.role === "user")!;
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: session.id,
        runId: run.id,
        messageId: userMessage.id,
        action: "saved",
        memory: saved,
      }),
    );

    const strip = await screen.findByText(/Remembered:/);
    expect(strip.closest("#thread-message-" + userMessage.id)).toBeTruthy();
    expect(receiptEntry(/Remembered:/)?.id).toBe(`thread-message-${userMessage.id}`);
  });

  it("does not pin a receipt whose save turn fell out of the loaded history window; it appears in place once the older page loads", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    const messages = longChat(30); // 60 messages > HISTORY_PAGE_DEFAULT (50)
    expect(messages.length).toBeGreaterThan(HISTORY_PAGE_DEFAULT);
    server.messages.set("sess_1", messages);
    const oldMemory = memory(
      "mem_old",
      "GitHub issue 和 PR 相关操作（认领/assign、评论、创建/更新/关闭 issue）都不需要先征求 owner 同意",
    );
    server.memories.push(oldMemory);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_0",
        messageId: "u_0",
        action: "saved",
        memory: oldMemory,
        at: 103,
      }),
    );

    const { store, user } = renderLive(server);
    await waitReady();
    await waitFor(() => expect(store.getState().sessions[0]?.loaded).toBe(true));
    // The anchor message is on an older page: no stale Remembered footer on the newest window.
    expect(store.getState().sessions[0]?.hasOlder).toBe(true);
    expect(screen.queryByText(/Remembered:/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Load earlier messages" }));
    const strip = await screen.findByText(/Remembered:/);
    expect(strip.closest("#thread-message-u_0")).toBeTruthy();
    expect(receiptEntry(/Remembered:/)?.id).toBe("thread-message-u_0");
  });

  it("keeps a later replacement from leaving the old memory snapshot pinned at the bottom", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    const turns = 30;
    const messages = Array.from({ length: turns }, (_, index) =>
      turn(index, index === turns - 1 ? { userId: "u_recent", runId: "run_recent" } : {}),
    ).flat();
    server.messages.set("sess_1", messages);
    const oldText = "GitHub issue 和 PR 相关操作（认领/assign、评论）都不需要先征求 owner 同意";
    const newText = "Always confirm before closing an issue.";
    const oldMemory = memory("mem_old", oldText);
    const newMemory = memory("mem_new", newText);
    server.memories.push(oldMemory, newMemory);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_0",
        messageId: "u_0",
        action: "saved",
        memory: oldMemory,
        at: 103,
      }),
    );
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_recent",
        messageId: "u_recent",
        action: "replaced",
        memory: newMemory,
        replaced: oldMemory,
        at: 100 + (turns - 1) * 20 + 2,
      }),
    );

    const { store, user } = renderLive(server);
    await waitReady();
    await waitFor(() => expect(store.getState().sessions[0]?.loaded).toBe(true));

    // The old save happened before the loaded window: no stale snapshot footer.
    expect(screen.queryByText(oldText)).toBeNull();
    expect(screen.queryByText(/GitHub issue 和 PR 相关操作/)).toBeNull();
    // The replacement is anchored to the recent turn.
    const recent = receiptEntry(new RegExp(newText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(recent?.id).toBe("thread-message-u_recent");

    // Loading earlier pages restores the old receipt where it belongs, not as a footer.
    await user.click(screen.getByRole("button", { name: "Load earlier messages" }));
    const old = await screen.findByText(new RegExp(oldText.slice(0, 18)));
    expect(old.closest("#thread-message-u_0")).toBeTruthy();
  });

  it("resolves a legacy receipt without messageId by its run id to the right turn, not the last message", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      message("u1", "user", "First", 100, "run_1"),
      message("a1", "assistant", "One", 110, "run_1"),
      message("u2", "user", "Second", 200, "run_2"),
      message("a2", "assistant", "Two", 210, "run_2"),
      message("u3", "user", "Third", 300, "run_3"),
      message("a3", "assistant", "Three", 310, "run_3"),
    ]);
    const saved = memory("mem_run", "Reply in Chinese.");
    server.memories.push(saved);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_2",
        action: "saved",
        memory: saved,
        at: 205,
      }),
    );

    renderLive(server);
    await waitReady();
    const strip = await screen.findByText(/Remembered:/);
    expect(strip.closest("#thread-message-u2")).toBeTruthy();
    expect(receiptEntry(/Remembered:/)?.id).toBe("thread-message-u2");
  });

  it("recovers an anchorless legacy receipt by timestamp when it falls in the loaded history, and hides one that cannot be placed", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      message("u1", "user", "First", 100, "run_1"),
      message("a1", "assistant", "One", 110, "run_1"),
      message("u2", "user", "Second", 200, "run_2"),
      message("a2", "assistant", "Two", 210, "run_2"),
      message("u3", "user", "Third", 300, "run_3"),
      message("a3", "assistant", "Three", 310, "run_3"),
    ]);
    const near = memory("mem_near", "Likes aisle seats.");
    const lost = memory("mem_lost", "Old snapshot that should not be a footer.");
    server.memories.push(near, lost);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "",
        action: "saved",
        memory: near,
        at: 205,
      }),
    );
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "",
        action: "saved",
        memory: lost,
        at: 1,
      }),
    );

    renderLive(server);
    await waitReady();
    const strip = await screen.findByText(/Likes aisle seats\./);
    expect(strip.closest("#thread-message-u2")).toBeTruthy();
    expect(receiptEntry(/Likes aisle seats\./)?.id).toBe("thread-message-u2");
    expect(screen.queryByText(/Old snapshot that should not be a footer\./)).toBeNull();
  });

  it("shows the current memory text on an anchored receipt after the memory was edited", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      message("u1", "user", "I like the window.", 100, "run_1"),
      message("a1", "assistant", "Noted.", 110, "run_1"),
    ]);
    server.memories.push(memory("mem_edit", "Prefers aisle seats.", { updatedAt: 500 }));
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_1",
        messageId: "u1",
        action: "saved",
        memory: memory("mem_edit", "Prefers window seats.", { updatedAt: 105 }),
        at: 105,
      }),
    );

    renderLive(server);
    await waitReady();
    const strip = await screen.findByText(/Prefers aisle seats\./);
    expect(strip.closest("#thread-message-u1")).toBeTruthy();
    expect(screen.queryByText(/Prefers window seats\./)).toBeNull();
  });

  it("folds an owner-side Restore from history into the anchored receipt instead of a footer row", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      message("u1", "user", "I prefer the aisle.", 100, "run_1"),
      message("a1", "assistant", "Got it.", 110, "run_1"),
    ]);
    const saved = memory("mem_fold", "Prefers aisle seats.");
    server.memories.push(saved);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_1",
        messageId: "u1",
        action: "saved",
        memory: saved,
        at: 105,
      }),
    );
    // The Restore route records a session-wide event with no message of its own.
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "",
        action: "restored",
        memory: saved,
        at: 500,
      }),
    );

    renderLive(server);
    await waitReady();
    const strip = await screen.findByText(/Restored:/);
    expect(strip.closest("#thread-message-u1")).toBeTruthy();
    expect(screen.getAllByText(/Restored:/)).toHaveLength(1);
    expect(screen.queryByText(/Remembered:/)).toBeNull();
    expect(screen.queryByText(/Prefers aisle seats\./, { selector: ".receiptEntry *" })).toBeNull();
  });

  it("keeps Undo and Restore on an anchored receipt after reload", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      message("u1", "user", "I prefer the aisle.", 100, "run_1"),
      message("a1", "assistant", "Got it.", 110, "run_1"),
    ]);
    const saved = memory("mem_undo", "Prefers aisle seats.");
    server.memories.push(saved);
    server.emit(
      "bot_1",
      memoryChanged({
        sessionId: "sess_1",
        runId: "run_1",
        messageId: "u1",
        action: "saved",
        memory: saved,
        at: 105,
      }),
    );

    const { user } = renderLive(server);
    await waitReady();
    const entry = () => screen.getByText(/Prefers aisle seats\./).closest(".entry") as HTMLElement;
    expect(entry().id).toBe("thread-message-u1");

    await user.click(within(entry()).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "deleteMemory" && call.args[0] === "mem_undo")).toBe(true),
    );
    act(() => {
      server.emit(
        "bot_1",
        memoryChanged({
          sessionId: "sess_1",
          runId: "",
          action: "forgotten",
          memory: saved,
        }),
      );
    });
    await waitFor(() => expect(within(entry()).getByText("Forgotten")).toBeTruthy());
    expect(entry().id).toBe("thread-message-u1");

    await user.click(within(entry()).getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "restoreMemory" && call.args[0] === "mem_undo")).toBe(true),
    );
    act(() => {
      server.emit(
        "bot_1",
        memoryChanged({
          sessionId: "sess_1",
          runId: "",
          action: "restored",
          memory: saved,
        }),
      );
    });
    await waitFor(() => expect(within(entry()).getByText(/Restored:/)).toBeTruthy());
    expect(entry().id).toBe("thread-message-u1");
  });
});
