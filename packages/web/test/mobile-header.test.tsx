import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiWorkV2 } from "@tinybots/protocol";
import { addBusyDemo, addWorkDemo } from "../src/lib/demo-deck";
import App from "../src/App";
import { createAppStore, getActiveSession, type AppStore } from "../src/lib/store";
import { avatarForTheme, BOT_THEMES } from "../src/lib/theme";
import { finishedLabel } from "../src/lib/when";
import { FakeLiveServer } from "./fake-live";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];
const activeId = (store: AppStore): string => getActiveSession(store.getState()).id;
const realMatchMedia = window.matchMedia;

function mockViewport(mobile: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: mobile && query.includes("max-width: 800px"),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => mockViewport(true));

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.destroy();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: realMatchMedia,
  });
});

function setup(prepare?: (store: AppStore) => void) {
  const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
  stores.push(store);
  prepare?.(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

function toggle(): HTMLElement {
  return screen.getByRole("button", { name: /chat header/i });
}

describe("mobile chat header", () => {
  it("opens Chat settings from Rename and closes the menu", async () => {
    const { store, user } = setup();
    const open = vi.spyOn(store, "openScreen");
    await user.click(toggle());
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(open).toHaveBeenCalledWith({ name: "session" });
    expect(await screen.findByRole("dialog", { name: "Chat settings" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Current chat" })).toBeNull();
  });

  it("keeps the menu open after a failed archive and closes on success", async () => {
    const { store, user } = setup();
    const archive = vi.spyOn(store, "archiveSession").mockResolvedValueOnce(false).mockResolvedValue(true);
    const bar = within(toggle().closest<HTMLElement>(".mh-slim")!);
    expect(bar.queryByRole("button", { name: /Archive/ })).toBeNull();
    await user.click(toggle());
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(archive).toHaveBeenCalledWith(activeId(store));
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("renders the slim header collapsed and drops the bottom tabs", () => {
    setup();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("group", { name: "Switch bot" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Workspace" })).toBeNull();
    expect(screen.getByRole("button", { name: "Jump to" })).toBeTruthy();
  });

  it("toggles only the current chat menu from the header, avatar and scrim", async () => {
    const { user } = setup();
    const thread = document.getElementById("thread")!;
    thread.scrollTop = 140;
    await user.click(toggle());
    const menu = screen.getByRole("region", { name: "Current chat" });
    expect(toggle().getAttribute("aria-controls")).toBe(menu.id);
    expect(thread.scrollTop).toBe(140);
    expect(within(menu).getByText("Tokyo flight")).toBeTruthy();
    expect(within(menu).getByText("Needs you")).toBeTruthy();
    expect(within(menu).queryByText(/Hotel in Kyoto|Pip|New chat/)).toBeNull();
    expect(within(menu).queryByText(/Work in this chat|Artifacts from this chat/)).toBeNull();
    await user.click(toggle());
    expect(menu.isConnected).toBe(false);
    const avatar = screen.getByRole("button", { name: "Open chat menu, current Sunny" });
    await user.click(avatar);
    expect(avatar.getAttribute("aria-expanded")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Close chat menu" }));
    expect(avatar.getAttribute("aria-expanded")).toBe("false");
  });

  it("collapses on an external chat or bot change", async () => {
    const { store, user } = setup();
    for (const id of ["kyoto", "project-notes"]) {
      await user.click(toggle());
      act(() => store.selectSession(id));
      expect(activeId(store)).toBe(id);
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("hides the pending indicator once the approval has expired", async () => {
    const { user } = setup((store) => {
      getActiveSession(store.getState()).approvals![0]!.expiresAt = Date.now() - 1;
    });
    await user.click(toggle());
    const menu = within(screen.getByRole("region", { name: "Current chat" }));
    expect(menu.queryByText("Needs you")).toBeNull();
  });

  it("loads only missing lists once per opening", async () => {
    const { store, user } = setup((store) => {
      const state = store.getState();
      const deck = state.decks!.sunny!;
      deck.loaded.outputs = false;
      deck.loaded.works = false;
    });
    const outputs = vi.spyOn(store, "loadOutputs");
    const works = vi.spyOn(store, "loadWorks");
    const deck = vi.spyOn(store, "loadDeck");
    await user.click(toggle());
    expect(outputs).toHaveBeenCalledWith("sunny");
    expect(works).toHaveBeenCalledWith("sunny");
    // Finishing the work request while outputs are pending must not fetch them twice.
    store.getState().decks!.sunny!.loaded.works = true;
    act(() => store.setToast("Updated"));
    await user.click(toggle());
    store.getState().decks!.sunny!.loaded.outputs = true;
    await user.click(toggle());
    expect(outputs).toHaveBeenCalledTimes(1);
    expect(works).toHaveBeenCalledTimes(1);
    expect(deck).not.toHaveBeenCalled();
  });

  it("shows active and completed works from this chat newest-completed first and opens threads", async () => {
    const now = new Date(2026, 11, 23, 15, 30).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const { store, user } = setup((store) => {
      addWorkDemo(store.getState(), now);
      const works = store.getState().decks!.sunny!.works;
      const doneDemo = works.find((work) => work.id === "work_demo_hotels")!;
      works.push(
        { ...works[0]!, id: "other-active", title: "Elsewhere active", originSessionId: "kyoto" },
        {
          ...doneDemo,
          id: "other-done",
          title: "Elsewhere done",
          originSessionId: "kyoto",
          finishedAt: now - 30_000,
        },
        {
          ...doneDemo,
          id: "work_failed_newest",
          title: "Check JR Pass blackout dates",
          state: "failed",
          createdAt: now - 5 * 60_000,
          startedAt: now - 3 * 60_000 - 30_000,
          finishedAt: now - 2 * 60_000,
        },
        {
          ...doneDemo,
          id: "work_stopped_older",
          title: "Export calendar invites",
          state: "stopped",
          createdAt: now - 26 * 3_600_000,
          startedAt: now - 25 * 3_600_000 - 45_000,
          finishedAt: now - 25 * 3_600_000,
        },
        {
          ...doneDemo,
          id: "work_done_out_of_range_ts",
          title: "Check visa requirements",
          state: "done",
          createdAt: now - 30 * 60_000,
          startedAt: now - 30 * 60_000,
          finishedAt: Number.MAX_SAFE_INTEGER,
        },
        {
          ...doneDemo,
          id: "work_done_invalid_ts",
          title: "Check luggage policy",
          state: "done",
          createdAt: now - 60 * 60_000,
          startedAt: now - 60 * 60_000,
          finishedAt: Number.NaN,
        },
      );
    });
    const open = vi.spyOn(store, "openWorkThread").mockImplementation(() => {});
    await user.click(toggle());
    const menu = within(screen.getByRole("region", { name: "Current chat" }));
    const section = menu.getByText("Work in this chat").closest("section")!;
    const rows = within(section).getAllByRole("button");
    expect(rows).toHaveLength(7);
    expect(rows.map((row) => row.querySelector(".mh-title")?.textContent)).toEqual([
      "Compare nonstop flights & rail pass",
      "File travel budget ticket",
      "Check JR Pass blackout dates",
      "Shortlist Kyoto Station hotels",
      "Check visa requirements",
      "Check luggage policy",
      "Export calendar invites",
    ]);

    expect(rows[0]!.textContent).toMatch(/Compare nonstop flights & rail pass.*Running.*2:15/);
    expect(rows[0]!.querySelector(".workingDot")).toBeTruthy();
    expect(rows[1]!.textContent).toMatch(/File travel budget ticket.*Needs secret/);
    expect(rows[2]!.textContent).toContain("Failed");
    expect(rows[2]!.textContent).toContain(finishedLabel(now - 2 * 60_000, now));
    expect(rows[2]!.textContent).toContain("1:30");
    expect(rows[3]!.textContent).toContain("Done");
    expect(rows[3]!.textContent).toContain(finishedLabel(now - 9 * 60_000, now));
    expect(rows[3]!.textContent).toContain("4:00");
    expect(rows[4]!.querySelector(".mh-meta")?.textContent).toBe("Done");
    expect(rows[4]!.textContent).not.toMatch(/NaN|Invalid Date/);
    expect(rows[5]!.querySelector(".mh-meta")?.textContent).toBe("Done");
    expect(rows[5]!.textContent).not.toMatch(/NaN|Invalid Date/);
    expect(rows[6]!.textContent).toContain("Stopped");
    expect(rows[6]!.textContent).toContain("Yesterday");
    expect(rows[6]!.textContent).toContain("0:45");
    expect(menu.queryByText(/Elsewhere active|Elsewhere done/)).toBeNull();

    await user.click(rows[3]!);
    expect(open).toHaveBeenCalledWith("sunny", "work_demo_hotels");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    await user.click(toggle());
    const activeRow = within(screen.getByRole("region", { name: "Current chat" })).getByRole("button", {
      name: /Compare nonstop flights.*Running/,
    });
    await user.click(activeRow);
    expect(open).toHaveBeenCalledWith("sunny", "work_demo_audit");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("shows Work in this chat when only completed works exist and hides it when none belong here", async () => {
    const now = new Date(2026, 11, 23, 15, 30).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const { store, user } = setup((store) => {
      addWorkDemo(store.getState(), now);
      const sunnyDeck = store.getState().decks!.sunny!;
      sunnyDeck.works = sunnyDeck.works.filter((work) => work.id === "work_demo_hotels");
    });
    await user.click(toggle());
    const menu = within(screen.getByRole("region", { name: "Current chat" }));
    expect(menu.getByText("Work in this chat")).toBeTruthy();
    expect(menu.getByRole("button", { name: /Shortlist Kyoto Station hotels.*Done/ })).toBeTruthy();

    act(() => store.selectSession("kyoto"));
    await user.click(toggle());
    const kyotoMenu = within(screen.getByRole("region", { name: "Current chat" }));
    expect(kyotoMenu.queryByText("Work in this chat")).toBeNull();
  });

  it("updates an open menu live when a running work completes", async () => {
    const now = new Date(2026, 11, 23, 15, 30).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);

    const server = new FakeLiveServer();
    server.connections[0] = {
      ...server.connections[0]!,
      status: "ready",
      config: { gatewayId: "gw", modelId: "gpt-5" },
    };
    server.bots.push({
      id: "bot_1",
      name: "Sunny",
      themeColor: "apricot",
      personality: "Warm.",
      soul: "Be crisp.",
      modelConnectionId: "ai_gateway",
      modelId: "gpt-5",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    server.sessions.set("bot_1", [
      { id: "s_a", botId: "bot_1", title: "Tokyo flight", lastOpenedAt: 20, createdAt: 1, updatedAt: 20 },
    ]);
    server.messages.set("s_a", []);

    const makeWork = (id: string, overrides: Partial<ApiWorkV2>): ApiWorkV2 => ({
      id,
      botId: "bot_1",
      title: id,
      brief: "",
      source: "chat",
      originSessionId: "s_a",
      originRunId: null,
      originCallId: null,
      originMessageId: null,
      routineId: null,
      occurrenceKey: null,
      threadSessionId: `wt_${id}`,
      state: "running",
      needs: null,
      whenDone: "continue",
      executor: "codex",
      executorLocked: false,
      targetMachineId: null,
      targetCwd: null,
      currentRunId: `run_${id}`,
      resultSummary: null,
      resultMessageId: null,
      toolRounds: 2,
      chainDepth: 0,
      reportedAt: null,
      createdAt: now - 300_000,
      startedAt: now - 90_000,
      finishedAt: null,
      ...overrides,
    });

    const finishing = makeWork("w_finishing", {
      title: "Verify gate info",
      startedAt: now - 90_000,
    });
    const stillRunning = makeWork("w_running", {
      title: "Track baggage rules",
      startedAt: now - 120_000,
    });
    const earlierDone = makeWork("w_earlier", {
      title: "Check hotel confirmation",
      state: "done",
      currentRunId: null,
      startedAt: now - 600_000,
      finishedAt: now - 300_000,
    });
    server.works = [finishing, stillRunning, earlierDone];

    const store = createAppStore({ transport: server, storage: null });
    stores.push(store);
    const user = userEvent.setup();
    render(<App store={store} />);
    await screen.findByRole("log", { name: "Tokyo flight with Sunny" });

    await user.click(toggle());
    const menu = screen.getByRole("region", { name: "Current chat" });
    const titles = () =>
      within(within(menu).getByText("Work in this chat").closest("section")!)
        .getAllByRole("button")
        .map((row) => row.querySelector(".mh-title")?.textContent);

    await waitFor(() =>
      expect(titles()).toEqual(["Verify gate info", "Track baggage rules", "Check hotel confirmation"]),
    );

    const finishedAt = now - 10_000;
    const completedWork: ApiWorkV2 = {
      ...finishing,
      state: "done",
      currentRunId: null,
      finishedAt,
    };
    act(() => {
      server.emit("bot_1", {
        type: "work.changed",
        sessionId: completedWork.threadSessionId,
        runId: "run_w_finishing",
        item: {
          runId: "run_w_finishing",
          botId: "bot_1",
          sessionId: completedWork.threadSessionId,
          sessionTitle: "Work: Verify gate info",
          origin: "chat",
          state: "done",
          waitingOn: null,
          startedAt: completedWork.startedAt!,
          activeMs: 80_000,
          clockStartedAt: null,
          action: null,
          computer: null,
          finishedAt,
          result: "Confirmed gate 42.",
          offlineComputers: [],
        },
        workId: completedWork.id,
        work: completedWork,
      });
    });

    await waitFor(() =>
      expect(titles()).toEqual(["Track baggage rules", "Verify gate info", "Check hotel confirmation"]),
    );
    const updatedRow = within(menu).getByRole("button", { name: /Verify gate info/ });
    expect(updatedRow.querySelector(".workingDot")).toBeNull();
    expect(updatedRow.textContent).toContain("Done");
    expect(updatedRow.textContent).toContain(finishedLabel(finishedAt, now));
    expect(updatedRow.textContent).toContain("1:20");
  });

  it("lists only this chat's artifacts newest first and jumps to the source message", async () => {
    const { user } = setup((store) => {
      addWorkDemo(store.getState(), Date.now());
      const items = store.getState().decks!.sunny!.outputs;
      const first = items[0]!;
      if (first.type !== "artifact") throw new Error("Expected demo artifact");
      items.push(
        { ...first, id: "new", kind: "html", title: "", createdAt: Date.now(), messageId: "tokyo-a1" },
        { ...first, type: "image", id: "screen", source: "computer", mimeType: "image/png",
          width: 32, height: 32, caption: "Screenshot", sourceLabel: "Mac" },
      );
    });
    const scroll = vi.fn();
    document.getElementById("thread-message-tokyo-a1")!.scrollIntoView = scroll;
    await user.click(toggle());
    const menu = within(screen.getByRole("region", { name: "Current chat" }));
    const section = menu.getByText("Artifacts from this chat").closest("section")!;
    const rows = within(section).getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toMatch(/Untitled artifact.*Interactive.*Just now/);
    expect(rows[1]!.textContent).toMatch(/Tokyo & Kyoto itinerary map.*Diagram.*18m ago/);
    await user.click(rows[0]!);
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("focusing the composer collapses to the keyboard layout", async () => {
    const { user, container } = setup();
    await user.click(toggle());
    await user.click(screen.getByRole("textbox"));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeTruthy();
    act(() => (document.activeElement as HTMLElement).blur());
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeNull();
  });

  it("collapses when scrolling the thread down and expands on a pull at the top", async () => {
    const { user } = setup();
    const thread = document.getElementById("thread") as HTMLElement;
    await user.click(toggle());
    thread.scrollTop = 80;
    fireEvent.scroll(thread);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    thread.scrollTop = 0;
    fireEvent.pointerDown(thread, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(thread, { clientX: 102, clientY: 170 });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("expands on a touch pull at the top even when the browser never ends the gesture", () => {
    setup();
    const thread = document.getElementById("thread") as HTMLElement;
    thread.scrollTop = 0;
    fireEvent.touchStart(thread, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(thread, { touches: [{ clientX: 102, clientY: 130 }] });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    fireEvent.touchMove(thread, { touches: [{ clientX: 102, clientY: 160 }] });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.touchCancel(thread);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps a touch pull alive when Chromium fires pointercancel after the first touchmove", () => {
    setup();
    const thread = document.getElementById("thread") as HTMLElement;
    thread.scrollTop = 0;
    fireEvent.pointerDown(thread, { pointerType: "touch", clientX: 100, clientY: 100 });
    fireEvent.touchStart(thread, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(thread, { touches: [{ clientX: 101, clientY: 110 }] });
    fireEvent.pointerCancel(thread, { pointerType: "touch" });
    fireEvent.touchMove(thread, { touches: [{ clientX: 102, clientY: 190 }] });
    fireEvent.touchEnd(thread, { changedTouches: [{ clientX: 102, clientY: 190 }] });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("ignores touch pulls when the thread is scrolled or the drag is sideways", () => {
    setup();
    const thread = document.getElementById("thread") as HTMLElement;
    thread.scrollTop = 40;
    fireEvent.touchStart(thread, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(thread, { touches: [{ clientX: 100, clientY: 200 }] });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    thread.scrollTop = 0;
    fireEvent.touchStart(thread, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(thread, { touches: [{ clientX: 220, clientY: 160 }] });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("does not expand on short pulls or when the thread is scrolled", () => {
    setup();
    const thread = document.getElementById("thread") as HTMLElement;
    fireEvent.pointerDown(thread, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(thread, { clientX: 100, clientY: 120 });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    thread.scrollTop = 40;
    fireEvent.pointerDown(thread, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(thread, { clientX: 100, clientY: 200 });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the keyboard layout while focus moves inside the composer and clears it on leaving", async () => {
    const { user, container } = setup();
    const textbox = screen.getByRole("textbox");
    await user.click(textbox);
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeTruthy();
    fireEvent.change(textbox, { target: { value: "hi" } });
    await user.tab();
    expect(document.activeElement?.closest("#composer")).toBeTruthy();
    expect(document.activeElement).not.toBe(textbox);
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeTruthy();
    await user.tab();
    expect(document.activeElement?.closest("#composer")).toBeTruthy();
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeTruthy();
    await user.tab();
    expect(document.activeElement?.closest("#composer")).toBeNull();
    expect(container.querySelector(".mobileChatHeader.isKeyboard")).toBeNull();
  });

  it("sending a message collapses", async () => {
    const { user } = setup();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    await user.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await user.click(screen.getByRole("button", { name: /send/i }));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("swiping the slim header cycles chats, wraps, and does not toggle", () => {
    const { store } = setup();
    const botId = store.getState().activeBotId;
    const ids = store
      .getState()
      .sessions.filter((item) => item.botId === botId)
      .map((item) => item.id);
    expect(ids.length).toBeGreaterThan(1);
    const start = activeId(store);
    const header = toggle();
    fireEvent.pointerDown(header, { clientX: 200, clientY: 20 });
    fireEvent.pointerUp(header, { clientX: 140, clientY: 22 });
    expect(activeId(store)).not.toBe(start);
    fireEvent.click(header);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    fireEvent.pointerDown(toggle(), { clientX: 100, clientY: 20 });
    fireEvent.pointerUp(toggle(), { clientX: 160, clientY: 20 });
    expect(activeId(store)).toBe(start);
  });

  it("swipes with touch events on the header and the thread switch chats", () => {
    const { store } = setup();
    const start = activeId(store);
    const header = toggle();
    fireEvent.touchStart(header, { touches: [{ clientX: 250, clientY: 20 }] });
    fireEvent.touchMove(header, { touches: [{ clientX: 200, clientY: 22 }] });
    fireEvent.touchEnd(header, { changedTouches: [{ clientX: 150, clientY: 22 }] });
    const afterHeader = activeId(store);
    expect(afterHeader).not.toBe(start);
    fireEvent.click(header);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    const thread = document.getElementById("thread") as HTMLElement;
    fireEvent.touchStart(thread, { touches: [{ clientX: 300, clientY: 300 }] });
    fireEvent.touchEnd(thread, { changedTouches: [{ clientX: 200, clientY: 304 }] });
    expect(activeId(store)).not.toBe(afterHeader);
  });

  it("a cancelled touch gesture and a vertical touch drag do not switch chats", () => {
    const { store } = setup();
    const start = activeId(store);
    const thread = document.getElementById("thread") as HTMLElement;
    fireEvent.touchStart(thread, { touches: [{ clientX: 300, clientY: 300 }] });
    fireEvent.touchCancel(thread);
    fireEvent.touchEnd(thread, { changedTouches: [{ clientX: 100, clientY: 300 }] });
    fireEvent.touchStart(thread, { touches: [{ clientX: 300, clientY: 300 }] });
    fireEvent.touchEnd(thread, { changedTouches: [{ clientX: 200, clientY: 420 }] });
    expect(activeId(store)).toBe(start);
  });

  it("short or vertical header drags do not switch chats", () => {
    const { store } = setup();
    const start = activeId(store);
    fireEvent.pointerDown(toggle(), { clientX: 200, clientY: 20 });
    fireEvent.pointerUp(toggle(), { clientX: 180, clientY: 20 });
    fireEvent.pointerDown(toggle(), { clientX: 200, clientY: 20 });
    fireEvent.pointerUp(toggle(), { clientX: 140, clientY: 120 });
    expect(activeId(store)).toBe(start);
  });

  it("swiping the thread switches chats unless it starts in a code block", () => {
    const { store } = setup();
    const thread = document.getElementById("thread") as HTMLElement;
    const start = activeId(store);
    const pre = document.createElement("pre");
    thread.appendChild(pre);
    fireEvent.pointerDown(pre, { clientX: 300, clientY: 300 });
    fireEvent.pointerUp(pre, { clientX: 200, clientY: 302 });
    expect(activeId(store)).toBe(start);
    fireEvent.pointerDown(thread, { clientX: 300, clientY: 300 });
    fireEvent.pointerUp(thread, { clientX: 200, clientY: 302 });
    expect(activeId(store)).not.toBe(start);
  });

  it("uses a navigation glyph and pins New chat and the three illustrated shortcuts outside the list", async () => {
    const { user, store } = setup();
    const create = vi.spyOn(store, "createSession");
    const jump = screen.getByRole("button", { name: "Jump to" });
    const glyph = jump.querySelector("svg");
    expect(glyph?.getAttribute("fill")).toBe("currentColor");
    expect(glyph?.querySelector("path")?.getAttribute("d")).not.toBe("M5 12h.1m6.9 0h.1m6.9 0h.1");
    await user.click(jump);
    const sheet = within(await screen.findByRole("dialog", { name: "Jump to" }));
    const list = sheet.getByText("Hotel in Kyoto").closest(".mh-chats")!;
    const shortcuts = sheet.getByRole("navigation", { name: "Shortcuts" });
    expect(list.contains(shortcuts)).toBe(false);
    expect(Array.from(shortcuts.querySelectorAll("img"), (img) => img.src.split("/").pop()))
      .toEqual(["deck.webp", "bots.webp", "settings.webp"]);
    expect(sheet.queryByText("Chat settings")).toBeNull();
    const fresh = sheet.getByRole("button", { name: "New chat with Sunny" });
    expect(list.contains(fresh)).toBe(false);
    await user.click(fresh);
    expect(create).toHaveBeenCalledWith("sunny");
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
  });

  it.each(BOT_THEMES.map((theme) => theme.id))(
    "leaves the %s avatar tiles to the neutral stylesheet backdrop",
    async (theme) => {
      const { user } = setup((store) => {
        for (const bot of store.getState().bots) bot.theme = theme;
      });
      const avatar = screen.getByRole("button", { name: "Open chat menu, current Sunny" });
      expect(avatar.classList.contains("mh-avatar")).toBe(true);
      expect(avatar.querySelector("img")?.getAttribute("src")).toBe(avatarForTheme(theme));
      expect(avatar.style.background).toBe("");
      await user.click(screen.getByRole("button", { name: "Jump to" }));
      const sheet = await screen.findByRole("dialog", { name: "Jump to" });
      const portraits = Array.from(sheet.querySelectorAll<HTMLImageElement>(".mh-chats h3 img"));
      expect(portraits).toHaveLength(2);
      for (const portrait of portraits) {
        expect(portrait.getAttribute("src")).toBe(avatarForTheme(theme));
        expect(portrait.style.background).toBe("");
      }
    },
  );

  it("opens another chat with the current bot from Jump to", async () => {
    const { user, store } = setup();
    await user.click(screen.getByRole("button", { name: "Jump to" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Jump to" }));
    await user.click(sheet.getByRole("button", { name: /Hotel in Kyoto/ }));
    expect(activeId(store)).toBe("kyoto");
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
  });

  it("groups other chats by bot, skips work threads and selects across bots", async () => {
    const { user, store } = setup((store) => {
      const state = store.getState();
      addBusyDemo(state, Date.now());
      addWorkDemo(state, Date.now());
      state.bots.push({ ...state.bots[0]!, id: "empty", name: "Empty" });
    });
    await user.click(screen.getByRole("button", { name: "Jump to" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Jump to" }));
    const groups = sheet.getAllByRole("region");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Sunny", "Pip", "Empty"]);
    expect(sheet.queryByText("Tokyo flight")).toBeNull();
    expect(sheet.queryByText(/^Work:/)).toBeNull();
    expect(within(groups[0]!).getByRole("button", { name: /Hotel in Kyoto.*Approval needed/ })).toBeTruthy();
    expect(within(groups[0]!).getByRole("button", { name: "Passport renewal" })).toBeTruthy();
    expect(within(groups[2]!).getByText("No chats yet")).toBeTruthy();
    await user.click(within(groups[1]!).getByRole("button", { name: /Weekly report.*Working/ }));
    expect(store.getState().activeBotId).toBe("pip");
    expect(activeId(store)).toBe("weekly-report");
    expect(store.getState().openSessionByBot.pip).toBe("weekly-report");
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
  });

  it.each([
    ["Bots", /Bots/, "bots"],
    ["Settings", /^Settings/, "appSettings"],
  ])("%s shortcut routes and closes the sheet", async (_name, label, screenName) => {
    const { user, store } = setup();
    await user.click(screen.getByRole("button", { name: "Jump to" }));
    const sheet = await screen.findByRole("dialog", { name: "Jump to" });
    await user.click(within(sheet).getByRole("button", { name: label }));
    expect(store.getState().modalStack[0]?.name).toBe(screenName);
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
  });

  it("closes with Escape, the close button and a drag down, returning focus to Jump to", async () => {
    const { user } = setup();
    const jump = screen.getByRole("button", { name: "Jump to" });
    await user.click(jump);
    await screen.findByRole("dialog", { name: "Jump to" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(jump));

    await user.click(jump);
    await user.click(await screen.findByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();

    await user.click(jump);
    const title = await screen.findByRole("heading", { name: "Jump to" });
    const top = title.closest(".mh-sheet-top") as HTMLElement;
    fireEvent.pointerDown(top, { clientY: 10 });
    fireEvent.pointerUp(top, { clientY: 90 });
    expect(screen.queryByRole("dialog", { name: "Jump to" })).toBeNull();
  });
});

describe("desktop shell", () => {
  it("keeps the desktop header and no mobile header", () => {
    mockViewport(false);
    setup();
    expect(screen.queryByRole("button", { name: /chat header/i })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Bots and sessions" })).toBeTruthy();
    vi.restoreAllMocks();
  });
});
