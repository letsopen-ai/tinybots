import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiRoutine } from "@tinybots/protocol";
import App from "../src/App";
import { LiveApiError } from "../src/lib/live";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  vi.restoreAllMocks();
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

function serverWithChats() {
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
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const originChat = {
    id: "sess_origin",
    botId: "bot_1",
    title: "Tokyo planning",
    lastOpenedAt: 30,
    createdAt: 1,
    updatedAt: 30,
  };
  const plainChat = {
    id: "sess_plain",
    botId: "bot_1",
    title: "Random notes",
    lastOpenedAt: 20,
    createdAt: 2,
    updatedAt: 20,
  };
  const ownRoutineChat = {
    id: "sess_own_rt",
    botId: "bot_1",
    title: "Morning brief",
    lastOpenedAt: 10,
    createdAt: 3,
    updatedAt: 10,
  };
  server.sessions.set("bot_1", [originChat, plainChat, ownRoutineChat]);
  server.messages.set("sess_origin", []);
  server.messages.set("sess_plain", []);
  server.messages.set("sess_own_rt", []);
  return { server, originChat, plainChat, ownRoutineChat };
}

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: memoryStorage() });
  stores.push(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

async function openRoutines(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(
    within(screen.getByRole("complementary", { name: "Bots and sessions" })).getByRole("button", {
      name: "Bots",
    }),
  );
  const panel = await screen.findByRole("dialog", { name: "Bots" });
  await user.click(within(panel).getByRole("button", { name: "Sunny settings" }));
  await user.click(
    within(within(panel).getByRole("group", { name: "Sunny settings pages" })).getByRole("button", {
      name: "Routines",
    }),
  );
  return screen.getByRole("dialog", { name: "Bots" });
}

function originRoutine(patch: Partial<ApiRoutine> = {}): ApiRoutine {
  return {
    id: "rt_origin_1",
    botId: "bot_1",
    name: "Flight price check",
    schedule: { kind: "daily", time: "09:00" },
    scheduleText: "every day at 09:00 (UTC)",
    timeZone: "UTC",
    prompt: "Check Tokyo flight prices.",
    runIn: "origin-chat",
    enabled: true,
    nextRunAt: Date.now() + 3_600_000,
    lastRunAt: null,
    lastOutcome: null,
    lastReason: null,
    sessionId: "sess_origin",
    createdAt: 100,
    ...patch,
  };
}

describe("Origin-chat scheduled tasks UI and archive safety", () => {
  it("shows Scheduled badge in sidebar for active origin-chat tasks, keeps own-chat mark distinct, and treats missing runIn as own-chat", async () => {
    const { server } = serverWithChats();
    const legacyOwnChat = {
      id: "rt_legacy_own",
      botId: "bot_1",
      name: "Morning brief",
      schedule: { kind: "daily", time: "08:00" },
      scheduleText: "every day at 08:00 (UTC)",
      timeZone: "UTC",
      prompt: "Summarize news.",
      enabled: true,
      nextRunAt: Date.now() + 3_600_000,
      lastRunAt: null,
      lastOutcome: null,
      lastReason: null,
      sessionId: "sess_own_rt",
      createdAt: 50,
    } as unknown as ApiRoutine; // Deliberately omits runIn to test older-server compatibility.

    const pausedOrigin = originRoutine({
      id: "rt_paused_plain",
      name: "Paused check",
      sessionId: "sess_plain",
      enabled: false,
      nextRunAt: null,
    });
    server.routines.push(originRoutine(), legacyOwnChat, pausedOrigin);

    renderLive(server);
    await screen.findByRole("button", { name: /App settings/ });

    const sidebar = screen.getByRole("complementary", { name: "Bots and sessions" });
    const originBtn = await within(sidebar).findByRole("button", {
      name: /Open Tokyo planning with Sunny, scheduled/,
    });
    expect(within(originBtn).getByText("Scheduled")).toBeTruthy();
    // Origin chat is NOT labelled as a dedicated Routine chat.
    expect(within(originBtn).queryByRole("img", { name: "Routine chat" })).toBeNull();

    // Own-chat routine (even with missing runIn) keeps its Routine chat clock mark and is NOT given the origin-chat Scheduled badge.
    const ownBtn = within(sidebar).getByRole("button", {
      name: "Open Morning brief with Sunny",
    });
    expect(within(ownBtn).getByRole("img", { name: "Routine chat" })).toBeTruthy();
    expect(within(ownBtn).queryByText("Scheduled")).toBeNull();

    // Chat with only a paused origin-chat task does NOT show Scheduled indicator.
    const plainBtn = within(sidebar).getByRole("button", {
      name: "Open Random notes with Sunny",
    });
    expect(within(plainBtn).queryByText("Scheduled")).toBeNull();
  });

  it("supports creating, inspecting, and editing origin-chat vs own-chat routines in the web form", async () => {
    const { server } = serverWithChats();
    const { user } = renderLive(server);
    await screen.findByRole("button", { name: /App settings/ });

    const panel = await openRoutines(user);
    await user.click(within(panel).getByRole("button", { name: /New routine for Sunny/ }));

    const formDialog = await screen.findByRole("dialog", { name: "New routine" });
    const whereGroup = within(formDialog).getByRole("group", { name: "Where it runs" });
    const ownChoice = within(whereGroup).getByRole("button", { name: "Its own new chat" });
    const existingChoice = within(whereGroup).getByRole("button", { name: "An existing chat" });
    expect(ownChoice.getAttribute("aria-pressed")).toBe("true");
    expect(within(formDialog).queryByLabelText("Chat to run in")).toBeNull();

    // Choose existing chat and pick "Tokyo planning".
    await user.click(existingChoice);
    expect(existingChoice.getAttribute("aria-pressed")).toBe("true");
    expect(within(formDialog).getByText(/Runs in place in the selected chat/i)).toBeTruthy();
    const select = within(formDialog).getByLabelText("Chat to run in");
    await user.selectOptions(select, "sess_origin");

    await user.type(within(formDialog).getByLabelText("Routine name"), "Check gate");
    await user.type(within(formDialog).getByLabelText("Routine prompt"), "Check departure gate.");
    await user.click(within(formDialog).getByRole("button", { name: "Create routine" }));

    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "createRoutine")).toBe(true),
    );
    const createCall = server.calls.find((call) => call.method === "createRoutine")!;
    expect(createCall.args[1]).toMatchObject({
      name: "Check gate",
      runIn: "origin-chat",
      sessionId: "sess_origin",
    });

    // RoutinesScreen row shows Scheduled · runs in Tokyo planning.
    const botsPanel = await screen.findByRole("dialog", { name: "Bots" });
    expect(within(botsPanel).getByText(/Scheduled · runs in Tokyo planning/)).toBeTruthy();

    // Opening Edit preserves origin-chat mode, shows Scheduled status + bound chat, and allows switching back to own-chat.
    await user.click(within(botsPanel).getByRole("button", { name: "Edit Check gate" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit routine" });
    expect(within(editDialog).getByText("Scheduled")).toBeTruthy();
    expect(within(editDialog).getByText(/Runs in Tokyo planning/)).toBeTruthy();
    expect(
      within(within(editDialog).getByRole("group", { name: "Where it runs" }))
        .getByRole("button", { name: "An existing chat" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    await user.click(
      within(within(editDialog).getByRole("group", { name: "Where it runs" })).getByRole(
        "button",
        { name: "Its own new chat" },
      ),
    );
    await user.click(within(editDialog).getByRole("button", { name: "Save routine" }));

    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "updateRoutine")).toBe(true),
    );
    const updateCall = server.calls.find((call) => call.method === "updateRoutine")!;
    expect(updateCall.args[1]).toMatchObject({ runIn: "own-chat" });
    expect(server.routines[0]?.runIn).toBe("own-chat");
    expect(server.routines[0]?.sessionId).toBeNull();
  });

  it("warns before archiving a chat with active bound tasks in sidebar, cancels cleanly, and deletes active tasks on confirm", async () => {
    const { server } = serverWithChats();
    const active1 = originRoutine({ id: "rt_a1", name: "Flight price check" });
    const active2 = originRoutine({ id: "rt_a2", name: "Hotel reminder" });
    const paused = originRoutine({
      id: "rt_p1",
      name: "Paused alert",
      enabled: false,
      nextRunAt: null,
    });
    server.routines.push(active1, active2, paused);

    const { store, user } = renderLive(server);
    await screen.findByRole("button", { name: /App settings/ });
    await waitFor(() => expect(store.getState().routines?.length).toBe(3));

    // Archiving a plain chat with no active bound tasks needs no confirmation.
    const sidebar = screen.getByRole("complementary", { name: "Bots and sessions" });
    await user.click(within(sidebar).getByRole("button", { name: "Archive chat Random notes" }));
    await waitFor(() =>
      expect(server.calls.some((c) => c.method === "archiveSession" && c.args[1] === "sess_plain")).toBe(
        true,
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Archiving Tokyo planning opens confirmation naming both active tasks (not the paused one).
    await user.click(within(sidebar).getByRole("button", { name: "Archive chat Tokyo planning" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText(/2 active scheduled tasks/)).toBeTruthy();
    expect(within(confirmDialog).getByText("Flight price check")).toBeTruthy();
    expect(within(confirmDialog).getByText("Hotel reminder")).toBeTruthy();
    expect(within(confirmDialog).queryByText("Paused alert")).toBeNull();

    // Cancel is a safe no-op: no API call and nothing changes.
    await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(
      server.calls.some((c) => c.method === "archiveSession" && c.args[1] === "sess_origin"),
    ).toBe(false);
    expect(store.getState().sessions.some((s) => s.id === "sess_origin")).toBe(true);

    // Confirming archives with confirmDeleteScheduledTasks: true and removes active bound tasks (keeping paused).
    await user.click(within(sidebar).getByRole("button", { name: "Archive chat Tokyo planning" }));
    const confirmAgain = await screen.findByRole("alertdialog");
    await user.click(
      within(confirmAgain).getByRole("button", { name: "Archive and delete 2 tasks" }),
    );
    await waitFor(() =>
      expect(
        server.calls.some(
          (c) =>
            c.method === "archiveSession" &&
            c.args[1] === "sess_origin" &&
            (c.args[2] as { confirmDeleteScheduledTasks?: boolean } | undefined)
              ?.confirmDeleteScheduledTasks === true,
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(store.getState().sessions.some((s) => s.id === "sess_origin")).toBe(false),
    );
    expect(store.getState().routines?.map((r) => r.id)).toEqual(["rt_p1"]);
  });

  it("shows archive confirmation from SessionScreen (Chat settings modal) and handles cancel + confirm", async () => {
    const { server } = serverWithChats();
    server.routines.push(originRoutine({ id: "rt_modal", name: "Gate alert" }));

    const { store, user } = renderLive(server);
    await screen.findByRole("button", { name: /App settings/ });
    await waitFor(() => expect(store.getState().routines?.length).toBe(1));

    // Open Chat settings modal for the active session ("Tokyo planning").
    store.openScreen({ name: "session" });
    const sessionDialog = await screen.findByRole("dialog", { name: "Chat settings" });
    await user.click(within(sessionDialog).getByRole("button", { name: "Archive chat" }));

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Gate alert")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(server.calls.filter((c) => c.method === "archiveSession")).toHaveLength(0);

    await user.click(within(sessionDialog).getByRole("button", { name: "Archive chat" }));
    const confirm2 = await screen.findByRole("alertdialog");
    await user.click(within(confirm2).getByRole("button", { name: "Archive and delete task" }));
    await waitFor(() =>
      expect(store.getState().sessions.some((s) => s.id === "sess_origin")).toBe(false),
    );
    expect(store.getState().routines).toEqual([]);
  });

  it("shows archive confirmation from MobileChatMenu and surfaces server scheduled_tasks_bound if local state missed tasks", async () => {
    const { server } = serverWithChats();
    server.routines.push(originRoutine({ id: "rt_mob", name: "Mobile task" }));

    // Simulate mobile viewport so MobileChatHeader / MobileChatMenu renders.
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const { store, user } = renderLive(server);
      await waitFor(() => expect(store.getState().routines?.length).toBe(1));

      // Open MobileChatMenu.
      const toggle = await screen.findByRole("button", { name: /chat header/i });
      await user.click(toggle);
      const menu = document.getElementById("mobile-chat-menu")!;
      expect(menu).toBeTruthy();

      await user.click(within(menu).getByRole("button", { name: "Archive" }));
      const confirm = await screen.findByRole("alertdialog");
      expect(within(confirm).getByText("Mobile task")).toBeTruthy();
      await user.click(within(confirm).getByRole("button", { name: "Archive and delete task" }));
      await waitFor(() =>
        expect(store.getState().sessions.some((s) => s.id === "sess_origin")).toBe(false),
      );

      // Now test stale local state: server rejects with scheduled_tasks_bound when local state missed a task.
      const serverSpy = vi
        .spyOn(server, "archiveSession")
        .mockRejectedValueOnce(
          new LiveApiError(
            409,
            "scheduled_tasks_bound",
            'This chat has 1 active scheduled task ("Hidden task"). Confirm archiving to delete it.',
          ),
        );
      const ok = await store.archiveSession("sess_plain");
      expect(ok).toBe(false);
      expect(serverSpy).toHaveBeenCalled();
      expect(store.getState().toast).toContain("Hidden task");
      expect(store.getState().sessions.some((s) => s.id === "sess_plain")).toBe(true);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
