import { afterEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { formatFullTimestamp, formatMessageTime } from "../src/lib/message-time";
import { FakeLiveServer } from "./fake-live";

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

describe("message timestamps", () => {
  it("always shows a subtle natural-time timestamp on user and assistant messages", async () => {
    const server = new FakeLiveServer();
    server.connections[0] = {
      ...server.connections[0]!,
      status: "ready",
      config: { gatewayId: "gw", modelId: "fake-model" },
    };
    server.bots.push({
      id: "bot_1",
      name: "Sunny",
      themeColor: "apricot",
      personality: "Warm and concise.",
      soul: "You are Sunny, a helpful personal assistant.",
      modelConnectionId: "ai_gateway",
      modelId: "fake-model",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    server.sessions.set("bot_1", [
      {
        id: "sess_1",
        botId: "bot_1",
        title: "Timestamps",
        lastOpenedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const today = new Date();
    const todayAt = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 30).getTime();
    const yesterdayAt = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - 1,
      9,
      5,
    ).getTime();
    const olderAt = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - 40,
      14,
      30,
    ).getTime();
    server.messages.set("sess_1", [
      { id: "u1", sessionId: "sess_1", role: "user", text: "Hello there", createdAt: todayAt },
      {
        id: "a1",
        sessionId: "sess_1",
        role: "assistant",
        text: "Hi back",
        createdAt: yesterdayAt,
        toolUse: { used: 2, limit: 5 },
      },
      { id: "u2", sessionId: "sess_1", role: "user", text: "Old question", createdAt: olderAt },
    ]);

    const store = createAppStore({ transport: server, storage: memoryStorage() });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("Hello there");

    const checkTime = (text: string, at: number) => {
      const entry = screen.getByText(text).closest(".entry") as HTMLElement;
      const time = entry.querySelector<HTMLTimeElement>(".messageInfo time");
      expect(time, `timestamp for “${text}”`).toBeTruthy();
      expect(time!.getAttribute("datetime")).toBe(new Date(at).toISOString());
      expect(time!.title).toBe(formatFullTimestamp(at));
      expect(time!.textContent).toBe(formatMessageTime(at, Date.now()));
    };
    checkTime("Hello there", todayAt);
    checkTime("Hi back", yesterdayAt);
    checkTime("Old question", olderAt);

    // The assistant's metadata shares the row but stays folded behind its toggle.
    const assistantEntry = screen.getByText("Hi back").closest(".entry") as HTMLElement;
    expect(within(assistantEntry).getByRole("button", { name: "2 tools" })).toBeTruthy();
    expect(within(assistantEntry).queryByText("Tool calls: 2/5")).toBeNull();
  });
});
