import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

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

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function serverWithBot() {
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
  const session = {
    id: "sess_1",
    botId: "bot_1",
    title: "Hello",
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  server.sessions.set("bot_1", [session]);
  server.messages.set("sess_1", []);
  return { server, session };
}

function testMachine(id = "mac_1", name = "MacBook Pro") {
  return {
    id,
    name,
    state: "active" as const,
    platform: "macos" as const,
    bots: null,
    toolsHash: null,
    tools: [],
    paused: false,
    nodeVersion: "0.1.0",
    online: true,
    lastSeen: Date.now(),
    createdAt: 1,
    updatedAt: 1,
  };
}

async function liveStore(server: FakeLiveServer, storage = memoryStorage()) {
  const store = createAppStore({ transport: server, storage });
  stores.push(store);
  await waitFor(() => store.getState().auth === "ready");
  return store;
}

describe("live store", () => {
  it("enters the sign-in state on 401 and loads no demo data", async () => {
    const server = new FakeLiveServer();
    server.config.auth401 = true;
    const store = createAppStore({ transport: server, storage: memoryStorage() });
    stores.push(store);
    await waitFor(() => store.getState().auth === "signin");
    expect(store.getState().auth).toBe("signin");
    expect(store.getState().bots).toEqual([]);
    expect(store.getState().sessions).toEqual([]);
  });

  it("creates the first bot and chat, sends clientId and timeZone, and streams reply events", async () => {
    const server = new FakeLiveServer();
    server.connections[0] = {
      ...server.connections[0]!,
      status: "ready",
      config: { gatewayId: "gw", modelId: "fake-model" },
    };
    server.config.autoReply = false;
    const store = await liveStore(server);
    expect(store.getState().auth).toBe("ready");
    expect(store.getState().bots).toEqual([]);

    store.createBot({ name: "Sunny", theme: "apricot", connectionId: "gateway" });
    await waitFor(() => store.getState().bots.length === 1 && store.getState().sessions.length === 1);
    const bot = store.getState().bots[0]!;
    const session = store.getState().sessions[0]!;
    expect(bot.theme).toBe("apricot");
    expect(session.title).toBe("New chat");
    expect(store.getState().activeBotId).toBe(bot.id);

    store.setDraft(session.id, "Hello from Tokyo");
    store.sendMessage("Hello from Tokyo", session.id);
    await waitFor(() =>
      store.getState().sessions[0]?.messages.some((message) => message.role === "user") === true,
    );
    const sendCall = server.calls.find((call) => call.method === "sendMessage");
    expect(sendCall).toBeTruthy();
    const body = sendCall!.args[2] as { text: string; clientId?: string; timeZone?: string };
    expect(body.text).toBe("Hello from Tokyo");
    expect(body.clientId).toMatch(/.+/);
    expect(typeof body.timeZone).toBe("string");
    expect(store.getState().sessions[0]?.draft).toBe("");
    expect(store.getState().bots[0]?.run?.live).toBe(true);

    server.emit(bot.id, {
      type: "run.delta",
      sessionId: session.id,
      runId: store.getState().bots[0]!.run!.id,
      text: "Hello",
    });
    await waitFor(() => store.getState().sessions[0]?.streamText === "Hello");
    // Replaying the same sequence must not duplicate text.
    const duplicate = server.events.get(bot.id)!.at(-1)!;
    server.deliverDuplicate(bot.id, duplicate);
    expect(store.getState().sessions[0]?.streamText).toBe("Hello");

    server.emit(bot.id, {
      type: "run.delta",
      sessionId: session.id,
      runId: store.getState().bots[0]!.run!.id,
      text: " from the Hub.",
    });
    await waitFor(() => store.getState().sessions[0]?.streamText === "Hello from the Hub.");
    server.completeReply(bot.id, session.id, store.getState().bots[0]!.run!.id, "Hello from the Hub.");
    await waitFor(() => store.getState().bots[0]?.run === null);
    expect(store.getState().sessions[0]?.streamText).toBeUndefined();
    expect(store.getState().sessions[0]?.messages.at(-1)?.text).toBe("Hello from the Hub.");

    // Reload with a fresh store and same storage sees the same history from the Hub.
    const reloaded = await liveStore(server);
    expect(reloaded.getState().bots.map((entry) => entry.name)).toEqual(["Sunny"]);
    await waitFor(() => reloaded.getState().sessions[0]?.loaded === true);
    expect(reloaded.getState().sessions[0]?.messages.map((message) => message.text)).toEqual([
      "Hello from Tokyo",
      "Hello from the Hub.",
    ]);
  });

  it("clears submitted drafts from storage and keeps blocked sends in history", async () => {
    const { server, session } = serverWithBot();
    const storage = memoryStorage();
    server.config.failSend = true;
    const store = await liveStore(server, storage);
    store.setDraft(session.id, "draft survives");
    expect(store.getState().sessions[0]?.draft).toBe("draft survives");

    const restored = await liveStore(server, storage);
    expect(restored.getState().sessions[0]?.draft).toBe("draft survives");
    restored.sendMessage("draft survives", session.id);
    await waitFor(() => restored.getState().sessions[0]?.sending === false);
    expect(restored.getState().sessions[0]?.draft).toBe("");

    const reloaded = await liveStore(server, storage);
    expect(reloaded.getState().sessions[0]?.draft).toBe("");

    server.config.failSend = false;
    server.config.nextBlocked = {
      reason: "chatgpt_expired",
      message: "Your ChatGPT connection expired. Reconnect ChatGPT in Settings → Model, then send again.",
      recovery: "Open Model",
      nothingRan: true,
    };
    reloaded.sendMessage("draft survives", session.id);
    await waitFor(() => reloaded.getState().sessions[0]?.blocked === true);
    expect(reloaded.getState().sessions[0]?.draft).toBe("");
    const blocked = reloaded.getState().sessions[0]!;
    expect(blocked.sending).toBe(false);
    expect(blocked.messages).toMatchObject([{
      text: "draft survives",
      delivery: "failed",
      deliveryError: blocked.blockedResult?.message,
    }]);
    expect(blocked.blockedResult?.reason).toBe("chatgpt_expired");
  });

  it("surfaces a user interrupt without offering a retry, yet still retries the retained message", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    const store = await liveStore(server);
    store.sendMessage("First try", "sess_1");
    await waitFor(() => store.getState().bots[0]?.run !== null);
    const run = store.getState().bots[0]!.run!;
    server.stop("bot_1", "sess_1");
    await waitFor(() => store.getState().bots[0]?.run === null);
    const stopped = store.getState().sessions[0]!.messages.find((message) => message.role === "user")!;
    expect(stopped.outcome).toEqual({ status: "interrupted", text: "Interrupted by you.", by: "user" });

    store.retryMessage("sess_1", stopped.id);
    await waitFor(() => server.calls.filter((call) => call.method === "sendMessage").length === 2);
    const retryCall = server.calls.filter((call) => call.method === "sendMessage")[1]!;
    expect((retryCall.args[2] as { text: string }).text).toBe("First try");
    server.pause("bot_1", "sess_1");
    await waitFor(() => store.getState().bots[0]?.run?.paused === true);
    server.resume("bot_1", "sess_1");
    await waitFor(() => store.getState().bots[0]?.run?.paused === false);
    server.completeReply("bot_1", "sess_1", run.id, "Done later.");
  });

  it("runs two chats of one bot in parallel and scopes status, streaming and stop per chat", async () => {
    const { server } = serverWithBot();
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 2,
      createdAt: 2,
      updatedAt: 2,
    });
    server.messages.set("sess_2", []);
    server.config.autoReply = false;
    const store = await liveStore(server);

    store.sendMessage("Work in A", "sess_1");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_1")?.run !== null,
    );
    const runA = store.getState().sessions.find((item) => item.id === "sess_1")!.run!;

    // Switching to chat B finds an idle chat, not the bot's run from chat A.
    store.selectSession("sess_2");
    const second = store.getState().sessions.find((item) => item.id === "sess_2")!;
    expect(second.run).toBeNull();
    expect(second.streamText).toBeUndefined();
    expect(store.getState().bots[0]?.run?.id).toBe(runA.id);

    // Chat B can start its own run while A is still running.
    store.sendMessage("Work in B", "sess_2");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_2")?.run !== null,
    );
    const runB = store.getState().sessions.find((item) => item.id === "sess_2")!.run!;
    expect(runB.id).not.toBe(runA.id);
    expect(
      server.activeRunsForBot("bot_1").map((run) => run.id).sort(),
    ).toEqual([runA.id, runB.id].sort());

    server.emit("bot_1", {
      type: "run.delta",
      sessionId: "sess_1",
      runId: runA.id,
      text: "A chunk",
    });
    server.emit("bot_1", {
      type: "run.delta",
      sessionId: "sess_2",
      runId: runB.id,
      text: "B chunk",
    });
    await waitFor(
      () =>
        store.getState().sessions.find((item) => item.id === "sess_1")?.streamText ===
          "A chunk" &&
        store.getState().sessions.find((item) => item.id === "sess_2")?.streamText === "B chunk",
    );

    // Pausing A leaves B running.
    store.pauseRun("sess_1");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_1")?.run?.paused === true,
    );
    expect(store.getState().sessions.find((item) => item.id === "sess_2")?.run?.paused).toBe(false);

    // Stopping A does not stop B or clear B's stream.
    store.stopRun("sess_1");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_1")?.run === null,
    );
    const secondAfterStop = store.getState().sessions.find((item) => item.id === "sess_2")!;
    expect(secondAfterStop.run?.id).toBe(runB.id);
    expect(secondAfterStop.streamText).toBe("B chunk");
    expect(store.getState().bots[0]?.run?.id).toBe(runB.id);
    expect(store.getState().sessions.find((item) => item.id === "sess_1")?.streamRunId).toBeUndefined();

    server.completeReply("bot_1", "sess_2", runB.id, "B answer");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_2")?.run === null,
    );
    expect(store.getState().bots[0]?.run).toBeNull();
    expect(
      store.getState().sessions.find((item) => item.id === "sess_2")?.messages.at(-1)?.text,
    ).toBe("B answer");
  });

  it("hides memories when the route is 404 and stores memory receipts when available", async () => {
    const { server } = serverWithBot();
    server.config.memories404 = true;
    const store = await liveStore(server);
    await waitFor(() => store.getState().memoriesAvailable === false);

    const { server: server2 } = serverWithBot();
    const store2 = await liveStore(server2);
    await waitFor(() => store2.getState().memoriesAvailable === true);
    const now = Date.now();
    const memory = {
      id: "mem_1",
      botId: "bot_1",
      scope: "bot" as const,
      kind: "preference" as const,
      text: "Prefers window seats.",
      sourceSessionId: "sess_1",
      createdAt: now,
      updatedAt: now,
    };
    server2.memories.push(memory);
    server2.emit("bot_1", {
      type: "memory.changed",
      sessionId: "sess_1",
      runId: "run_1",
      messageId: "msg_1",
      action: "saved",
      memory,
    });
    await waitFor(() => store2.getState().sessions[0]?.memoryReceipts.length === 1);
    expect(store2.getState().sessions[0]?.memoryReceipts[0]?.action).toBe("saved");
    expect(store2.getState().memories.some((item) => item.text === "Prefers window seats.")).toBe(true);
  });

  it("handles model connection save results without exposing tokens or keys", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    const gatewayMessage = await store.saveGatewayConnection("gw-1", "provider/model");
    expect(gatewayMessage).toContain("ready");
    expect(server.connections[0]?.config.gatewayId).toBe("gw-1");

    const chatMessage = await store.saveChatGptConnection({
      accessToken: "very-secret-access-token",
      refreshToken: "very-secret-refresh-token",
      modelId: "gpt-5.6-luna",
    });
    expect(chatMessage).toContain("Connected");
    expect(JSON.stringify(store.getState().cloud.chatgpt)).not.toContain("very-secret");
    const putCall = server.calls.filter((call) => call.method === "putConnection").at(-1)!;
    expect(putCall.args[0]).toBe("chatgpt_legacy");

    const customMessage = await store.saveCustomConnection("https://llm.example.com/v1", "model-x");
    expect(customMessage).toContain("CUSTOM_API_KEY");
    expect(server.calls.filter((call) => call.method === "putConnection").length).toBe(3);
  });

  it("persists Blossom as a bot theme, creates with it and updates to it", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    await waitFor(() => store.getState().bots.length === 1);
    const sunnyId = store.getState().bots[0]!.id;

    store.setTheme(sunnyId, "blossom");
    await waitFor(() =>
      server.calls.some(
        (call) =>
          call.method === "updateBot" &&
          (call.args[1] as { themeColor?: string }).themeColor === "blossom",
      ),
    );
    expect(store.getState().bots[0]?.theme).toBe("blossom");
    const patch = server.calls.filter((call) => call.method === "updateBot").at(-1)!
      .args[1] as { themeColor?: string; avatar?: string };
    expect(patch).toMatchObject({ themeColor: "blossom", avatar: "auto" });

    store.createBot({ name: "Petal", theme: "blossom", connectionId: "gateway" });
    await waitFor(() => store.getState().bots.length === 2);
    const created = store.getState().bots.find((bot) => bot.name === "Petal")!;
    expect(created.theme).toBe("blossom");
    const createCall = server.calls.find((call) => call.method === "createBot")!;
    expect(createCall.args[0]).toMatchObject({ name: "Petal", themeColor: "blossom", avatar: "auto" });
    expect(server.bots.find((bot) => bot.name === "Petal")).toMatchObject({
      themeColor: "blossom",
      avatar: "auto",
    });
  });

  it("lists, renames and removes machines, pins for a bot, and reports 404 as unavailable", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    // A Hub without the machines endpoint reports 404 as unavailable.
    server.config.machines404 = true;
    await store.loadMachines();
    expect(store.getState().machinesAvailable).toBe(false);

    server.config.machines404 = false;
    server.machines = [
      {
        id: "mac_1",
        name: "MacBook Pro",
        state: "active",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [
          { def: { name: "screen", inputSchema: {} }, kind: "screen", readonly: false },
          { def: { name: "files", inputSchema: {} }, kind: "fs", readonly: false },
        ],
        paused: false,
        nodeVersion: "0.1.0",
        online: true,
        lastSeen: Date.now(),
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    store.loadMachines();
    await waitFor(() => store.getState().machines.length === 1);
    expect(store.getState().machinesAvailable).toBe(true);
    expect(store.getState().machines[0]).toMatchObject({
      name: "MacBook Pro",
      online: true,
      tools: { screen: true, folders: true, commands: false, agentCli: false },
    });
    store.togglePin("bot_1", "mac_1");
    await waitFor(() => server.calls.some((call) => call.method === "updateBot" && (call.args[1] as { pinnedMachineId?: string }).pinnedMachineId === "mac_1"));
    expect(store.getState().bots[0]?.pin).toBe("mac_1");
    const error = await store.renameMachine("mac_1", "Studio Mac");
    expect(error).toBeNull();
    expect(store.getState().machines[0]?.name).toBe("Studio Mac");

    // Local coding agent tools populate agentCli, agentIds, and friendly agentNames labels.
    server.machines = [
      {
        ...server.machines[0]!,
        id: "mac_agents",
        name: "Agent Mac",
        tools: [
          { def: { name: "agent_antigravity", inputSchema: {} }, kind: "agent", readonly: false },
          { def: { name: "agent_opencode", inputSchema: {} }, kind: "agent", readonly: false },
          { def: { name: "agent_pi", inputSchema: {} }, kind: "agent", readonly: false },
          { def: { name: "agent_grok", inputSchema: {} }, kind: "agent", readonly: false },
        ],
      },
    ];
    await store.loadMachines();
    await waitFor(() => store.getState().machines.some((m) => m.id === "mac_agents"));
    expect(store.getState().machines.find((m) => m.id === "mac_agents")).toMatchObject({
      tools: { screen: false, folders: false, commands: false, agentCli: true },
      agentNames: ["Antigravity", "opencode", "Pi", "Grok Build"],
      agentIds: ["antigravity", "opencode", "pi", "grok"],
    });
    server.machines = [{ ...server.machines[0]!, id: "mac_1", name: "Studio Mac", tools: [] }];
    await store.loadMachines();
    await waitFor(() => store.getState().machines.some((m) => m.id === "mac_1"));
    const removed = await store.removeMachine("mac_1");
    expect(removed).toBe(true);
    expect(store.getState().machines).toEqual([]);
    expect(store.getState().bots[0]?.pin).toBeNull();
    store.startPairing();
    await waitFor(() => store.getState().pairing?.code === "K7M9Q2X48RTV");
  });

  it("restores the previous computer choice when saving fails", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: null });

    server.config.failUpdateBot = "Could not save the computer choice.";
    store.chooseComputer("bot_1", { kind: "none" });
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "none", pin: null });
    await waitFor(() => store.getState().toast === "Could not save the computer choice.");
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: null });
    expect(server.bots[0]).toMatchObject({ computerMode: "auto", pinnedMachineId: null });

    const pinned = serverWithBot();
    pinned.server.bots[0]!.pinnedMachineId = "mac_1";
    const pinnedStore = await liveStore(pinned.server);
    expect(pinnedStore.getState().bots[0]).toMatchObject({
      computerMode: "auto",
      pin: "mac_1",
    });
    pinned.server.config.failUpdateBot = "Could not save the computer choice.";
    pinnedStore.chooseComputer("bot_1", { kind: "none" });
    expect(pinnedStore.getState().bots[0]).toMatchObject({ computerMode: "none", pin: null });
    await waitFor(() => pinnedStore.getState().toast === "Could not save the computer choice.");
    expect(pinnedStore.getState().bots[0]).toMatchObject({
      computerMode: "auto",
      pin: "mac_1",
    });
  });

  it("ignores an older computer choice success after a newer choice", async () => {
    const { server } = serverWithBot();
    server.machines = [testMachine()];
    const store = await liveStore(server);
    await store.loadMachines();
    expect(store.getState().machines).toHaveLength(1);

    const originalUpdateBot = server.updateBot.bind(server);
    const pending: Array<() => void> = [];
    server.updateBot = ((botId, patch) => {
      const result = originalUpdateBot(botId, patch);
      return new Promise<Awaited<ReturnType<FakeLiveServer["updateBot"]>>>((resolve, reject) => {
        pending.push(() => {
          void result.then(resolve, reject);
        });
      });
    }) as FakeLiveServer["updateBot"];

    store.chooseComputer("bot_1", { kind: "none" });
    store.chooseComputer("bot_1", { kind: "machine", machineId: "mac_1" });
    expect(pending).toHaveLength(2);
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: "mac_1" });

    // The newer response lands first; the older one from No computer arrives late.
    pending[1]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    pending[0]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: "mac_1" });
  });

  it("ignores an older computer choice failure after a newer choice", async () => {
    const { server } = serverWithBot();
    server.bots[0]!.pinnedMachineId = "mac_1";
    const store = await liveStore(server);
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: "mac_1" });

    const originalUpdateBot = server.updateBot.bind(server);
    let calls = 0;
    const pendingFailure: Array<(error: Error) => void> = [];
    server.updateBot = ((botId, patch) => {
      if (calls++ === 0) {
        return new Promise<never>((_resolve, reject) => {
          pendingFailure.push(reject);
        });
      }
      return originalUpdateBot(botId, patch);
    }) as FakeLiveServer["updateBot"];

    store.chooseComputer("bot_1", { kind: "none" });
    store.chooseComputer("bot_1", { kind: "auto" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: null });

    pendingFailure[0]!(new Error("older save failed"));
    await waitFor(() => store.getState().toast === "older save failed");
    expect(store.getState().bots[0]).toMatchObject({ computerMode: "auto", pin: null });
  });

  it("does not resurrect a run that finished before the send or click response arrives", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.config.finishBeforeResponse = {
      status: "failed",
      text: "The model connection rejected the key.",
    };
    const store = await liveStore(server);
    store.sendMessage("Fail at once", "sess_1");
    await waitFor(() => server.calls.some((call) => call.method === "sendMessage"));
    await waitFor(() => store.getState().sessions[0]?.sending === false);
    expect(store.getState().bots[0]?.run).toBeNull();
    const user = store.getState().sessions[0]?.messages.find((message) => message.role === "user");
    expect(user?.outcome?.status).toBe("failed");
    expect(user?.outcome?.text).toContain("rejected the key");

    // clickReply uses the same send result path.
    const { server: clickServer, session } = serverWithBot();
    const spec = {
      root: "card",
      elements: {
        card: { type: "Card", props: { title: "Pick" }, children: ["action"] },
        action: {
          type: "ActionButton",
          props: { label: "Pick" },
          children: [],
          on: { press: { action: "REPLY_ACTION", params: { message: "Clicked" } } },
        },
      },
    };
    clickServer.messages.set(session.id, [
      {
        id: "assistant_click",
        sessionId: session.id,
        role: "assistant",
        text: "Pick one",
        rich: spec,
        createdAt: 1,
      },
    ]);
    clickServer.config.autoReply = false;
    clickServer.config.finishBeforeResponse = {
      status: "failed",
      text: "The model connection rejected the key.",
    };
    const clickStore = await liveStore(clickServer);
    clickStore.clickReply(session.id, "assistant_click", "action", "Clicked");
    await waitFor(() => clickServer.calls.some((call) => call.method === "clickReply"));
    await waitFor(() => clickStore.getState().sessions[0]?.sending === false);
    expect(clickStore.getState().bots[0]?.run).toBeNull();
  });

  it("does not drop another session's queued event when a chat history loads", async () => {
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
    const makeSession = (id: string, title: string, lastOpenedAt: number) => ({
      id,
      botId: "bot_1",
      title,
      lastOpenedAt,
      createdAt: 1,
      updatedAt: 1,
    });
    server.sessions.set("bot_1", [
      makeSession("sess_a", "A", 300),
      makeSession("sess_b", "B", 200),
      makeSession("sess_c", "C", 100),
    ]);
    for (const id of ["sess_a", "sess_b", "sess_c"]) server.messages.set(id, []);
    const store = await liveStore(server);
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_a")?.loaded === true);

    const deferred = server.emit(
      "bot_1",
      {
        type: "session.message",
        sessionId: "sess_b",
        message: {
          id: "b_msg",
          sessionId: "sess_b",
          role: "user",
          text: "Queued B event",
          createdAt: 2,
        },
      },
      false,
    );

    // Loading C's history advances past the B event's seq globally, but the
    // queued B event must still be applied when it arrives.
    store.selectSession("sess_c");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_c")?.loaded === true);
    server.deliverEvent("bot_1", deferred);
    await waitFor(() =>
      store
        .getState()
        .sessions.find((item) => item.id === "sess_b")
        ?.messages.some((message) => message.id === "b_msg") === true,
    );
  });

  it("marks older chats as unloaded after refresh so they load again when opened", async () => {
    const { server } = serverWithBot();
    const second = {
      id: "sess_2",
      botId: "bot_1",
      title: "Older chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    server.sessions.get("bot_1")!.push(second);
    server.messages.set("sess_2", []);
    const store = await liveStore(server);
    store.selectSession("sess_2");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true);
    store.selectSession("sess_1");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_1")?.loaded === true);

    store.refresh();
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === false);
    const before = server.calls.filter((call) => call.method === "getHistory" && call.args[1] === "sess_2").length;
    store.selectSession("sess_2");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true);
    const after = server.calls.filter((call) => call.method === "getHistory" && call.args[1] === "sess_2").length;
    expect(after).toBe(before + 1);
  });

  it("keeps an empty-session user memory receipt visible and shows machineName next to a tool", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    const store = await liveStore(server);
    server.emit("bot_1", {
      type: "memory.changed",
      sessionId: "",
      runId: "",
      action: "saved",
      memory: {
        id: "mem_user",
        botId: "bot_1",
        scope: "bot",
        kind: "fact",
        text: "User added fact.",
        sourceSessionId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await waitFor(() => store.getState().sessions[0]?.memoryReceipts.length === 1);
    expect(store.getState().sessions[0]?.memoryReceipts[0]?.afterMessageId).toBe("");

    store.sendMessage("Use a tool", "sess_1");
    await waitFor(() => store.getState().bots[0]?.run !== null);
    const run = store.getState().bots[0]!.run!;
    server.emit("bot_1", {
      type: "run.tool",
      sessionId: "sess_1",
      runId: run.id,
      toolName: "current_time",
      status: "started",
      machineName: "MacBook Pro",
    });
    await waitFor(() =>
      store.getState().bots[0]?.run?.currentTool?.includes("MacBook Pro") === true,
    );
    expect(store.getState().bots[0]?.run?.currentTool).toContain("current_time");
  });

  it("names a new routine chat from run.started when session.message arrives first", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    const now = Date.now();
    server.routines.push({
      id: "rt_1",
      botId: "bot_1",
      name: "Morning routine",
      schedule: { kind: "daily", time: "09:00" },
      scheduleText: "every day at 09:00 (UTC)",
      timeZone: "UTC",
      prompt: "Say it",
      runIn: "own-chat",
      enabled: true,
      nextRunAt: now + 3_600_000,
      lastRunAt: null,
      lastOutcome: null,
      lastReason: null,
      sessionId: "sess_r",
      createdAt: now,
    });
    store.loadRoutines("bot_1");
    await waitFor(() => (store.getState().routines ?? []).some((routine) => routine.id === "rt_1"));
    server.sessions.get("bot_1")!.push({
      id: "sess_r",
      botId: "bot_1",
      title: "Morning routine",
      lastOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    server.messages.set("sess_r", []);

    // The Bot DO appends session.message before run.started, and routine.fired
    // starts an asynchronous session refresh. All three arrive before that
    // refresh resolves, so the placeholder title must be corrected from the run.
    server.emit("bot_1", {
      type: "routine.fired",
      routineId: "rt_1",
      sessionId: "sess_r",
      scheduledFor: now,
      status: "started",
      runId: "run_r",
    });
    server.emit("bot_1", {
      type: "session.message",
      sessionId: "sess_r",
      message: {
        id: "msg_r_user",
        sessionId: "sess_r",
        role: "user",
        text: "Say it",
        runId: "run_r",
        createdAt: now,
      },
    });
    server.emit("bot_1", {
      type: "run.started",
      sessionId: "sess_r",
      run: {
        id: "run_r",
        botId: "bot_1",
        origin: "routine",
        sessionId: "sess_r",
        sessionTitle: "Morning routine",
        sourceSessionId: "sess_r",
        sourceSessionTitle: "Morning routine",
        status: "running",
        startedAt: now,
        updatedAt: now,
      },
    });
    await waitFor(
      () => store.getState().sessions.find((session) => session.id === "sess_r")?.messages.length === 1,
    );
    expect(store.getState().sessions.find((session) => session.id === "sess_r")?.title).toBe(
      "Morning routine",
    );
  });

  it("ties connected detection to the pairing id and clears a vanished pending machine", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    const machine = (
      id: string,
      name: string,
      pairingId: string,
      online: boolean,
      createdAt = Date.now(),
    ) => ({
      id,
      name,
      state: "active" as const,
      pairingId,
      platform: "macos" as const,
      bots: null,
      toolsHash: null,
      tools: [],
      paused: false,
      nodeVersion: "0.1.0",
      online,
      lastSeen: online ? Date.now() : null,
      createdAt,
      updatedAt: createdAt,
    });

    server.machines = [machine("other", "Other Mac", "pair_other", true)];
    await store.loadMachines();
    store.startPairing();
    await waitFor(() => store.getState().pairing?.pairingId === "pair_1");

    // An unrelated online machine appearing must not be taken for our computer.
    server.machines.push(machine("target", "Target Mac", "pair_1", false, Date.now() + 10));
    await store.loadMachines();
    expect(store.getState().pairing?.connectedMachine).toBeNull();
    expect(store.getState().pairing?.pendingMachine).toEqual({
      id: "target",
      name: "Target Mac",
    });
    server.machines[0] = { ...server.machines[0]!, online: true, lastSeen: Date.now() };
    await store.loadMachines();
    expect(store.getState().pairing?.connectedMachine).toBeNull();

    // A pending computer that disappears clears the waiting state.
    server.machines = server.machines.filter((entry) => entry.id !== "target");
    await store.loadMachines();
    expect(store.getState().pairing?.pendingMachine).toBeNull();
    expect(store.getState().pairing?.connectedMachine).toBeNull();

    // When it returns online, the pairing resolves to it.
    server.machines.push(machine("target", "Target Mac", "pair_1", true, Date.now() + 20));
    await store.loadMachines();
    expect(store.getState().pairing?.pendingMachine).toBeNull();
    expect(store.getState().pairing?.connectedMachine).toEqual({
      id: "target",
      name: "Target Mac",
    });
  });

  it("falls back to a baseline candidate when a Hub omits pairingId", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    server.createPairingCode = async () => ({
      code: "K7M9Q2X48RTV",
      expiresAt: Date.now() + 600_000,
    });
    const machine = (
      id: string,
      name: string,
      online: boolean,
      createdAt: number,
    ) => ({
      id,
      name,
      state: "active" as const,
      platform: "macos" as const,
      bots: null,
      toolsHash: null,
      tools: [],
      paused: false,
      nodeVersion: "0.1.0",
      online,
      lastSeen: online ? Date.now() : null,
      createdAt,
      updatedAt: createdAt,
    });

    store.startPairing();
    await waitFor(() => store.getState().pairing !== null);
    const createdAt = Date.now() + 1000;
    // A pre-existing machine cannot be the candidate for this code.
    server.machines = [machine("older", "Older Mac", true, 1)];
    await store.loadMachines();
    expect(store.getState().pairing?.connectedMachine).toBeNull();
    expect(store.getState().pairing?.pendingMachine).toBeNull();

    server.machines.push(machine("first", "First Mac", false, createdAt));
    await store.loadMachines();
    expect(store.getState().pairing?.pendingMachine).toEqual({
      id: "first",
      name: "First Mac",
    });

    // A second machine appearing online must not replace the tracked candidate.
    server.machines.push(machine("second", "Second Mac", true, createdAt + 1));
    await store.loadMachines();
    expect(store.getState().pairing?.pendingMachine).toEqual({
      id: "first",
      name: "First Mac",
    });
    expect(store.getState().pairing?.connectedMachine).toBeNull();

    server.machines = server.machines.map((entry) =>
      entry.id === "first" ? { ...entry, online: true, lastSeen: Date.now() } : entry,
    );
    await store.loadMachines();
    expect(store.getState().pairing?.connectedMachine).toEqual({
      id: "first",
      name: "First Mac",
    });
  });

  it("loads devices, invites and signs out", async () => {
    const { server } = serverWithBot();
    server.devices = [
      { id: "dev_1", label: "Phone", createdAt: 1, lastSeenAt: 2, revokedAt: null, current: true },
      { id: "dev_2", label: "Laptop", createdAt: 1, lastSeenAt: 2, revokedAt: null, current: false },
    ];
    const store = await liveStore(server);
    store.loadDevices();
    await waitFor(() => (store.getState().devices ?? []).length === 2);
    store.createInvite();
    await waitFor(() => store.getState().invite?.url !== undefined);
    expect(store.getState().invite?.url).toContain("/invite#");
    store.revokeDevice("dev_2");
    await waitFor(() => store.getState().devices?.find((device) => device.id === "dev_2")?.revokedAt !== null);
    store.logout();
    await waitFor(() => store.getState().auth === "signin");
    expect(store.getState().bots).toEqual([]);
  });
});

describe("live store Milestone 1 Bots and App settings actions", () => {
  it("opens one Bots screen and expands a bot in place", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    store.openBots("overview");
    expect(store.getState().modalStack.at(-1)).toMatchObject({
      name: "bots",
      view: "overview",
    });

    store.expandBotsBot("bot_1", "model");
    expect(store.getState().modalStack).toHaveLength(1);
    expect(store.getState().modalStack.at(-1)).toMatchObject({
      name: "bots",
      view: "bot",
      botId: "bot_1",
      page: "model",
    });

    store.openBots("shared");
    expect(store.getState().modalStack).toHaveLength(1);
    expect(store.getState().modalStack.at(-1)).toMatchObject({
      name: "bots",
      view: "shared",
    });
  });

  it("ignores unknown bots and defaults the bot view to the active bot", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    store.openBots("bot", "missing");
    expect(store.getState().modalStack).toEqual([]);

    store.openBots("bot");
    expect(store.getState().modalStack.at(-1)).toMatchObject({
      name: "bots",
      view: "bot",
      botId: "bot_1",
    });
  });

  it("opens App settings in place and over Bots with a working Back", async () => {
    const { server } = serverWithBot();
    const store = await liveStore(server);
    store.openAppSettings();
    expect(store.getState().modalStack).toEqual([
      { name: "appSettings", page: "providers" },
    ]);
    store.openAppSettings("usage");
    expect(store.getState().modalStack).toEqual([
      { name: "appSettings", page: "usage" },
    ]);

    store.openBots("overview");
    store.openAppSettings("computers");
    expect(store.getState().modalStack.map((screen) => screen.name)).toEqual([
      "bots",
      "appSettings",
    ]);
    store.backScreen();
    expect(store.getState().modalStack).toHaveLength(1);
    expect(store.getState().modalStack.at(-1)).toMatchObject({
      name: "bots",
      view: "overview",
    });
  });
});

describe("live store: atomic send", () => {
  it("shows the sent message and clears the draft before the Hub responds", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const store = await liveStore(server);
    store.setDraft("sess_1", "Ship it today");

    store.sendMessage("Ship it today", "sess_1");

    // No await happened yet: the composer is empty and the bubble is there.
    const pending = store.getState().sessions[0]!;
    expect(pending.draft).toBe("");
    expect(pending.sending).toBe(true);
    expect(pending.messages).toHaveLength(1);
    expect(pending.messages.at(-1)).toMatchObject({ role: "user", text: "Ship it today", delivery: "sending" });
    const sendCall = server.calls.find((call) => call.method === "sendMessage")!;
    const clientId = (sendCall.args[2] as { clientId?: string }).clientId;
    expect(clientId).toBeTruthy();
    expect(pending.messages[0]!.id).toBe(clientId);

    releaseSend();
    await waitFor(() => store.getState().sessions[0]?.sending === false);

    // The echo and the acceptance response reconcile onto the same bubble.
    const settled = store.getState().sessions[0]!;
    expect(settled.messages).toHaveLength(1);
    expect(settled.messages[0]).toMatchObject({ id: clientId, role: "user", text: "Ship it today" });
    expect(settled.messages[0]!.runId).toBeTruthy();
    expect(settled.messages[0]!.delivery).toBeUndefined();
    expect(settled.messages[0]!.deliveryError).toBeUndefined();
    expect(settled.draft).toBe("");
  });

  it("sends once when Enter is pressed twice before the Hub responds", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const store = await liveStore(server);
    store.setDraft("sess_1", "Only once");

    store.sendMessage("Only once", "sess_1");
    store.sendMessage("Only once", "sess_1");
    store.sendMessage("Only once", "sess_1");

    expect(store.getState().sessions[0]?.messages).toHaveLength(1);
    releaseSend();
    await waitFor(() => store.getState().sessions[0]?.sending === false);
    expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
    expect(store.getState().sessions[0]?.messages).toHaveLength(1);
  });

  it("keeps a failed send in the thread with the network error", async () => {
    const { server } = serverWithBot();
    server.config.failSend = true;
    const store = await liveStore(server);
    store.setDraft("sess_1", "Please keep me");

    store.sendMessage("Please keep me", "sess_1");
    expect(store.getState().sessions[0]?.messages).toHaveLength(1);

    await waitFor(() => store.getState().sessions[0]?.sending === false);
    const session = store.getState().sessions[0]!;
    expect(session.messages).toMatchObject([
      { text: "Please keep me", delivery: "failed", deliveryError: expect.stringContaining("Network error") },
    ]);
    expect(session.draft).toBe("");
    expect(store.getState().toast).toContain("Network error");
  });

  it("retries once per attempt with the same client id and leaves a new draft alone", async () => {
    const { server, session } = serverWithBot();
    server.config.failSend = true;
    server.config.autoReply = false;
    const store = await liveStore(server);
    const chat = () => store.getState().sessions[0]!;
    store.sendMessage("Original", session.id);
    await waitFor(() => !chat().sending);
    const id = chat().messages[0]!.id;

    store.setDraft(session.id, "In progress");
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.retryMessage(session.id, id);
    store.retryMessage(session.id, id);
    expect(chat().messages).toMatchObject([{ id, delivery: "sending" }]);
    expect(chat().messages[0]!.deliveryError).toBeUndefined();
    expect(chat().sending).toBe(true);
    expect(store.getState().toast).toBeNull();
    const sends = server.calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(2);
    for (const call of sends) expect(call.args[2]).toMatchObject({ clientId: id, text: "Original" });

    release();
    await waitFor(() => !chat().sending);
    expect(chat().messages).toMatchObject([{ id, delivery: "failed" }]);
    server.config.failSend = false;
    store.retryMessage(session.id, id);
    await waitFor(() => !chat().sending);
    expect(chat().messages).toMatchObject([{ id, text: "Original" }]);
    expect(chat().messages[0]!.delivery).toBeUndefined();
    expect(chat().messages[0]!.deliveryError).toBeUndefined();
    expect(chat().draft).toBe("In progress");
  });

  it("keeps independent failures across refresh, new sends and individual retries", async () => {
    const { server, session } = serverWithBot();
    server.config.failSend = true;
    server.config.autoReply = false;
    const store = await liveStore(server);
    const chat = () => store.getState().sessions[0]!;
    for (const text of ["A", "B"]) {
      store.sendMessage(text, session.id);
      await waitFor(() => !chat().sending);
    }
    const [first, second] = chat().messages;
    session.title = "Refreshed";
    store.refresh();
    await waitFor(() => chat().title === "Refreshed");
    expect(chat().messages).toEqual([first, second]);

    server.config.failSend = false;
    store.sendMessage("C", session.id);
    expect(chat().messages.at(-1)).toMatchObject({ text: "C", delivery: "sending" });
    await waitFor(() => !chat().sending);
    expect(chat().messages.slice(0, 2)).toEqual([first, second]);
    for (const failed of [first!, second!]) {
      await server.stop("bot_1", session.id);
      store.retryMessage(session.id, failed.id);
      await waitFor(() => !chat().sending);
      expect(chat().messages.find((message) => message.id === failed.id)?.delivery).toBeUndefined();
      if (failed === first) expect(chat().messages[1]).toEqual(second);
    }
    expect(chat().messages.map((message) => message.text)).toEqual(["A", "B", "C"]);
  });

  describe("agent activity that ends while a history is loading", () => {
    /**
     * Serves agent activity from the persisted events. `finishDuringHistory`
     * ends the call after getHistory is requested but before it is read, so
     * history.lastSeq covers the final event and the stream never repeats it.
     */
    function agentServer(sessionId: string) {
      const { server } = serverWithBot();
      const emitState = (activitySeq: number, state: "running" | "completed") =>
        server.emit(
          "bot_1",
          {
            type: "agent.activity",
            sessionId,
            runId: "run_1",
            callId: "call_1",
            machineId: "mac_1",
            activitySeq,
            ts: activitySeq,
            event: { kind: "status", state },
          },
          false,
        );
      emitState(1, "running");

      const order: string[] = [];
      const getHistory = server.getHistory.bind(server);
      const control = {
        finishDuringHistory: false,
        finalEvent: null as ReturnType<typeof emitState> | null,
      };
      server.getHistory = async (botId, id) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (control.finishDuringHistory && !control.finalEvent) {
          control.finalEvent = emitState(2, "completed");
        }
        const history = await getHistory(botId, id);
        order.push("history");
        return history;
      };
      Object.assign(server, {
        getAgentActivity: async () => {
          order.push("activity");
          const events = (server.events.get("bot_1") ?? []).flatMap((event) =>
            event.type === "agent.activity"
              ? [{ seq: event.activitySeq, ts: event.ts, event: event.event }]
              : [],
          );
          return { activity: [{ callId: "call_1", sessionId, machineId: "mac_1", events }] };
        },
      });
      return { server, order, control };
    }

    const status = (store: AppStore, sessionId: string) =>
      store.getState().sessions.find((item) => item.id === sessionId)?.agentActivities?.call_1
        ?.status;

    it("restores the final state on refresh", async () => {
      const { server, order, control } = agentServer("sess_1");
      control.finishDuringHistory = true;
      const store = await liveStore(server);
      expect(order).toEqual(["history", "activity"]);
      expect(status(store, "sess_1")).toBe("completed");
    });

    it("restores the final state when an older chat is opened", async () => {
      const { server, control } = agentServer("sess_2");
      server.sessions.get("bot_1")!.push({
        id: "sess_2",
        botId: "bot_1",
        title: "Older chat",
        lastOpenedAt: 0,
        createdAt: 1,
        updatedAt: 1,
      });
      server.messages.set("sess_2", []);
      const store = await liveStore(server);
      expect(status(store, "sess_2")).toBe("running");

      control.finishDuringHistory = true;
      store.selectSession("sess_2");
      await waitFor(
        () => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true,
      );
      // The history already covers this event, so its late delivery is skipped.
      server.deliverEvent("bot_1", control.finalEvent!);
      await waitFor(() => status(store, "sess_2") === "completed");
    });
  });

  it("retains a send that fails after a refresh has requested history", async () => {
    const { server, session } = serverWithBot();
    const store = await liveStore(server);
    const getHistory = server.getHistory.bind(server);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const history = vi.spyOn(server, "getHistory").mockImplementationOnce(async (...args) => {
      const snapshot = await getHistory(...args);
      await hold;
      return snapshot;
    });
    session.title = "Updated";
    store.refresh();
    await waitFor(() => history.mock.calls.length === 1);
    server.config.failSend = true;
    store.sendMessage("During refresh", session.id);
    await waitFor(() => !store.getState().sessions[0]?.sending);
    release();
    await waitFor(() => store.getState().sessions[0]?.title === "Updated");
    expect(store.getState().sessions[0]?.messages).toMatchObject([
      { text: "During refresh", delivery: "failed" },
    ]);
  });

  it("keeps sending through echo and history, then reconciles a lost response by client id", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const send = server.sendMessage.bind(server);
    let loseResponse!: () => void;
    const response = new Promise<void>((resolve) => {
      loseResponse = resolve;
    });
    vi.spyOn(server, "sendMessage").mockImplementationOnce(async (...args) => {
      await send(...args);
      await response;
      throw new Error("Response lost");
    });
    const store = await liveStore(server);
    const chat = () => store.getState().sessions[0]!;
    store.sendMessage("Once", session.id);
    const id = chat().messages[0]!.id;
    await waitFor(() => !!chat().messages[0]?.runId);
    expect(chat().messages).toMatchObject([{ id, delivery: "sending" }]);
    session.title = "After echo";
    store.refresh();
    await waitFor(() => chat().title === "After echo");
    expect(chat().messages).toMatchObject([{ id, delivery: "sending" }]);
    loseResponse();
    await waitFor(() => !chat().sending);
    expect(chat().messages).toMatchObject([{ id, delivery: "failed", deliveryError: "Response lost" }]);

    store.retryMessage(session.id, id);
    await waitFor(() => !chat().sending);
    expect(server.messages.get(session.id)).toMatchObject([{ id, text: "Once" }]);
    expect(chat().messages).toMatchObject([{ id, text: "Once" }]);
    expect(chat().messages[0]!.delivery).toBeUndefined();
    expect(chat().messages[0]!.deliveryError).toBeUndefined();
  });

  it("settles a failed bubble when a late server echo arrives", async () => {
    const { server, session } = serverWithBot();
    server.config.failSend = true;
    const store = await liveStore(server);
    store.sendMessage("Late echo", session.id);
    await waitFor(() => !store.getState().sessions[0]?.sending);
    const { id, text, createdAt } = store.getState().sessions[0]!.messages[0]!;
    server.emit(session.botId, {
      type: "session.message",
      sessionId: session.id,
      message: { id, text, createdAt, sessionId: session.id, role: "user" },
    });
    const messages = store.getState().sessions[0]!.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.delivery).toBeUndefined();
    expect(messages[0]!.deliveryError).toBeUndefined();
  });

  it("does not overwrite a draft typed while a failing send is in flight", async () => {
    const { server } = serverWithBot();
    server.config.failSend = true;
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const store = await liveStore(server);

    store.sendMessage("First message", "sess_1");
    store.setDraft("sess_1", "Second message");
    releaseSend();

    await waitFor(() => store.getState().sessions[0]?.sending === false);
    const session = store.getState().sessions[0]!;
    expect(session.draft).toBe("Second message");
    expect(session.messages).toMatchObject([{ text: "First message", delivery: "failed" }]);
  });

  it("keeps the optimistic message when history loads during an in-flight send", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    // A newer chat owns the initial history load for bot_1, so sess_1 stays unloaded.
    server.sessions.set("bot_1", [
      session,
      { id: "sess_0", botId: "bot_1", title: "Newest", lastOpenedAt: 2, createdAt: 2, updatedAt: 2 },
    ]);
    server.messages.set("sess_0", []);
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const store = await liveStore(server);
    expect(store.getState().sessions.find((item) => item.id === session.id)?.loaded).toBe(false);

    store.sendMessage("Race message", session.id);
    // Selecting the session starts its history load while the send is pending.
    store.selectSession(session.id);
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === session.id)?.loaded === true,
    );
    const loading = store.getState().sessions.find((item) => item.id === session.id)!;
    expect(loading.sending).toBe(true);
    expect(loading.messages.at(-1)).toMatchObject({ text: "Race message", delivery: "sending" });
    expect(loading.messages.filter((message) => message.text === "Race message")).toHaveLength(1);

    releaseSend();
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === session.id)?.sending === false,
    );
    const settled = store.getState().sessions.find((item) => item.id === session.id)!;
    expect(settled.messages.filter((message) => message.text === "Race message")).toHaveLength(1);
  });

  it("keeps another session's draft when a send settles after switching", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const other = {
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 2,
      createdAt: 2,
      updatedAt: 2,
    };
    server.sessions.set("bot_1", [session, other]);
    server.messages.set("sess_2", []);
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const store = await liveStore(server);

    store.sendMessage("Hello from the first chat", session.id);
    store.setDraft("sess_2", "typed in the second chat");
    store.selectSession("sess_2");
    releaseSend();
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === session.id)?.sending === false,
    );

    const state = store.getState();
    const sending = state.sessions.find((item) => item.id === session.id)!;
    const second = state.sessions.find((item) => item.id === "sess_2")!;
    expect(sending.draft).toBe("");
    expect(sending.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(second.draft).toBe("typed in the second chat");
  });
});

describe("live store: optimistic reply clicks", () => {
  const CARD = {
    root: "card",
    elements: {
      card: { type: "Card", props: {}, children: ["go", "pick"] },
      go: {
        type: "ActionButton",
        props: { label: "Go" },
        children: [],
        on: { press: { action: "REPLY_ACTION", params: { message: "Go on" } } },
      },
      pick: {
        type: "Choices",
        props: { options: [{ label: "Friday" }, { label: "Saturday", message: "Book Saturday" }] },
        children: [],
      },
    },
  };

  async function clickSetup() {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set(session.id, [
      {
        id: "reply_1",
        sessionId: session.id,
        role: "assistant",
        text: "",
        blocks: [{ id: "b1", type: "ui", spec: CARD }],
        createdAt: 1,
      },
    ]);
    const store = await liveStore(server);
    const chat = () => store.getState().sessions[0]!;
    await waitFor(() => chat().loaded === true);
    return {
      server,
      session,
      store,
      chat,
      mine: () => chat().messages.filter((message) => message.role === "user"),
      stored: () => server.messages.get(session.id)!.filter((message) => message.role === "user"),
      clicks: () => server.calls.filter((call) => call.method === "clickReply"),
      // The fake delivers a click through its own sendMessage, so equal counts
      // mean the store itself sent no plain message.
      sends: () => server.calls.filter((call) => call.method === "sendMessage"),
      hold: () => {
        let release!: () => void;
        server.config.sendWait = new Promise<void>((resolve) => {
          release = resolve;
        });
        return release;
      },
      click: () => store.clickReply(session.id, "reply_1", "go", "Go on", "b1"),
    };
  }

  it("shows the message before the Hub responds and reconciles onto the same bubble", async () => {
    const t = await clickSetup();
    const release = t.hold();
    t.click();

    expect(t.chat().sending).toBe(true);
    expect(t.mine()).toMatchObject([{ text: "Go on", delivery: "sending" }]);
    const { id } = t.mine()[0]!;
    expect(id).toBeTruthy();
    expect(t.clicks().map((call) => call.args)).toEqual([
      ["bot_1", "sess_1", "reply_1", "go", "b1", null, id],
    ]);
    expect(t.stored()).toHaveLength(0);

    release();
    await waitFor(() => !t.chat().sending);
    expect(t.mine()).toHaveLength(1);
    const settled = t.mine()[0]!;
    expect(settled).toMatchObject({ id, text: "Go on" });
    expect(settled.delivery).toBeUndefined();
    expect(settled.deliveryError).toBeUndefined();
    expect(settled.replyClick).toBeUndefined();
    expect(t.stored().map((message) => message.id)).toEqual([id]);
    expect(t.chat().run?.id).toBe(settled.runId);
  });

  it("keeps a click that failed to send, and deletes it on request", async () => {
    const t = await clickSetup();
    t.server.config.failSend = true;
    t.click();
    await waitFor(() => !t.chat().sending);
    expect(t.mine()).toMatchObject([
      {
        text: "Go on",
        delivery: "failed",
        deliveryError: expect.stringContaining("Network error"),
        replyClick: { messageId: "reply_1", elementId: "go", blockId: "b1" },
      },
    ]);
    expect(t.store.getState().toast).toContain("Network error");

    t.store.discardFailedMessage(t.session.id, t.mine()[0]!.id);
    expect(t.mine()).toEqual([]);
    expect(t.store.getState().toast).toBeNull();
  });

  it("retries the same click, block and option with the same client id", async () => {
    const t = await clickSetup();
    t.server.config.failSend = true;
    t.store.clickReply(t.session.id, "reply_1", "pick", "Book Saturday", "b1", 1);
    await waitFor(() => !t.chat().sending);
    const { id } = t.mine()[0]!;

    // The failed click survives a history refresh with its target.
    t.session.title = "Refreshed";
    t.store.refresh();
    await waitFor(() => t.chat().title === "Refreshed");

    t.store.retryMessage(t.session.id, id);
    expect(t.mine()).toMatchObject([{ id, delivery: "sending" }]);
    await waitFor(() => !t.chat().sending);
    expect(t.mine()).toMatchObject([{ id, delivery: "failed" }]);

    t.server.config.failSend = false;
    t.store.retryMessage(t.session.id, id);
    await waitFor(() => !t.chat().sending);

    expect(t.clicks()).toHaveLength(3);
    for (const call of t.clicks()) {
      expect(call.args).toEqual(["bot_1", "sess_1", "reply_1", "pick", "b1", 1, id]);
    }
    expect(t.sends()).toHaveLength(3);
    expect(t.mine()).toMatchObject([{ id, text: "Book Saturday" }]);
    expect(t.mine()[0]!.delivery).toBeUndefined();
    expect(t.mine()[0]!.replyClick).toBeUndefined();
    expect(t.stored()).toMatchObject([{ id, text: "Book Saturday" }]);
  });

  it("does not repeat a click whose response was lost", async () => {
    const t = await clickSetup();
    const click = t.server.clickReply.bind(t.server);
    vi.spyOn(t.server, "clickReply").mockImplementationOnce(async (...args) => {
      await click(...args);
      throw new Error("Response lost");
    });
    t.click();
    await waitFor(() => !t.chat().sending);
    const { id } = t.mine()[0]!;
    expect(t.mine()).toMatchObject([
      { id, delivery: "failed", deliveryError: "Response lost", replyClick: { elementId: "go" } },
    ]);

    t.store.retryMessage(t.session.id, id);
    await waitFor(() => !t.chat().sending);
    expect(t.mine()).toHaveLength(1);
    expect(t.mine()[0]!.delivery).toBeUndefined();
    expect(t.stored().map((message) => message.id)).toEqual([id]);
  });

  it("allows one click or send in flight at a time", async () => {
    const t = await clickSetup();
    let release = t.hold();
    t.click();
    t.click();
    t.store.clickReply(t.session.id, "reply_1", "pick", "Friday", "b1", 0);
    t.store.sendMessage("Typed meanwhile", t.session.id);
    expect(t.mine()).toHaveLength(1);
    expect(t.clicks()).toHaveLength(1);
    release();
    await waitFor(() => !t.chat().sending);
    expect(t.sends()).toHaveLength(1);

    await t.server.stop("bot_1", t.session.id);
    release = t.hold();
    t.store.sendMessage("Typed first", t.session.id);
    t.click();
    expect(t.clicks()).toHaveLength(1);
    release();
    await waitFor(() => !t.chat().sending);

    await t.server.stop("bot_1", t.session.id);
    t.click();
    await waitFor(() => !t.chat().sending);
    expect(t.clicks()).toHaveLength(2);
    expect(t.mine().map((message) => message.text)).toEqual(["Go on", "Typed first", "Go on"]);
  });

  it("keeps a refused click with its reason and retries it once the chat is free", async () => {
    const t = await clickSetup();
    t.server.config.nextBlocked = {
      reason: "bot_busy",
      message: "This chat is already running a task.",
      recovery: "Open the running chat",
      nothingRan: true,
    };
    t.click();
    await waitFor(() => !t.chat().sending);
    const { id } = t.mine()[0]!;
    expect(t.chat().blocked).toBe(true);
    expect(t.chat().blockedResult?.reason).toBe("bot_busy");
    expect(t.mine()).toMatchObject([
      {
        delivery: "failed",
        deliveryError: "This chat is already running a task.",
        replyClick: { messageId: "reply_1", elementId: "go", blockId: "b1" },
      },
    ]);

    t.store.retryMessage(t.session.id, id);
    await waitFor(() => !t.chat().sending);
    expect(t.clicks().map((call) => call.args[6])).toEqual([id, id]);
    expect(t.mine()).toHaveLength(1);
    expect(t.mine()[0]!.delivery).toBeUndefined();
    expect(t.chat().blocked).toBe(false);
  });

  it("ignores a click without text", async () => {
    const t = await clickSetup();
    t.store.clickReply(t.session.id, "reply_1", "go", "  ", "b1");
    expect(t.mine()).toEqual([]);
    expect(t.clicks()).toEqual([]);
    expect(t.chat().sending).toBeFalsy();
  });
});

describe("chat archiving", () => {
  it("changes the open chat by recency, excluding work, and restores history on selection", async () => {
    const { server, session } = serverWithBot();
    server.sessions.get(session.botId)!.push(
      { ...session, id: "older", lastOpenedAt: 0 },
      { ...session, id: "work", kind: "work", lastOpenedAt: 2 },
      { ...session, id: "recent", lastOpenedAt: 3 },
    );
    const store = await liveStore(server);
    store.selectSession(session.id);
    expect(await store.archiveSession(session.id)).toBe(true);
    expect(server.calls).toContainEqual({ method: "archiveSession", args: [session.botId, session.id] });
    expect(store.getState().openSessionByBot[session.botId]).toBe("recent");
    expect(store.getState().sessions.some((item) => item.id === session.id)).toBe(false);
    expect(store.getState().archivedSessions[0]?.archivedAt).toEqual(expect.any(Number));
    expect(await store.restoreSession(session.id)).toBe(true);
    expect(store.getState().archivedSessions).toEqual([]);
    expect(store.getState().sessions.find((item) => item.id === session.id)).toMatchObject({
      archivedAt: null,
      loaded: false,
    });
    store.selectSession(session.id);
    await waitFor(() => store.getState().sessions.some((item) => item.id === session.id && item.loaded));
  });

  it("creates a replacement for the last chat and deletes only from the archive", async () => {
    const { server, session } = serverWithBot();
    const store = await liveStore(server);
    expect(await store.deleteSession(session.id)).toBe(false);
    expect(await store.archiveSession(session.id)).toBe(true);
    const [fresh] = store.getState().sessions;
    expect(fresh).toMatchObject({ title: "New chat", loaded: true });
    expect(store.getState().openSessionByBot[session.botId]).toBe(fresh!.id);
    expect(await store.deleteSession(session.id)).toBe(true);
    expect(store.getState().archivedSessions).toEqual([]);
    expect(store.getState().sessions).toEqual([fresh]);
    expect(server.calls.filter((call) => call.method === "createSession")).toHaveLength(1);
  });

  it("recovers on retry if archiving succeeded but creating the replacement failed", async () => {
    const { server, session } = serverWithBot();
    const store = await liveStore(server);
    vi.spyOn(server, "createSession").mockRejectedValueOnce(new Error("Offline"));
    expect(await store.archiveSession(session.id)).toBe(false);
    expect(store.getState().auth).toBe("error");
    expect(store.getState().sessions).toEqual([]);
    store.refresh();
    await waitFor(() => store.getState().auth === "ready");
    const [replacement] = store.getState().sessions;
    expect(replacement?.title).toBe("New chat");
    expect(store.getState().openSessionByBot[session.botId]).toBe(replacement!.id);
    expect((await server.listArchivedSessions(session.botId)).sessions[0]?.id).toBe(session.id);
  });

  it("keeps a busy chat open and reports the server refusal", async () => {
    const { server, session } = serverWithBot();
    const store = await liveStore(server);
    vi.spyOn(server, "archiveSession").mockRejectedValueOnce(new Error("Still stopping"));
    expect(await store.archiveSession(session.id)).toBe(false);
    expect(store.getState().toast).toBe("Still stopping");
    expect(store.getState().archivedSessions).toEqual([]);
    expect(store.getState().openSessionByBot[session.botId]).toBe(session.id);
    expect(store.getState().sessions[0]?.id).toBe(session.id);
  });
});

describe("P0-1 lightweight pulling", () => {
  function visibilityControl(initial: DocumentVisibilityState) {
    let visibility = initial;
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    return {
      set(next: DocumentVisibilityState) {
        visibility = next;
      },
      restore() {
        if (original) Object.defineProperty(document, "visibilityState", original);
      },
    };
  }

  function count(server: FakeLiveServer, method: string, sessionId?: string): number {
    return server.calls.filter(
      (call) =>
        call.method === method &&
        (sessionId === undefined || call.args[0] === sessionId || call.args[1] === sessionId),
    ).length;
  }

  it("normal reconnect replays missed durable events with zero history reloads", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const store = await liveStore(server);
    const before = count(server, "getHistory");
    expect(before).toBe(1);

    server.simulateDisconnect();
    await waitFor(() => store.getState().reconnecting === true);
    server.emit(
      "bot_1",
      {
        type: "session.message",
        sessionId: session.id,
        message: {
          id: "msg_while_away",
          sessionId: session.id,
          role: "assistant",
          text: "Arrived while away",
          createdAt: 2,
        },
      },
      false,
    );
    server.simulateReconnect();
    await waitFor(() => store.getState().reconnecting === false);
    await waitFor(() =>
      store.getState().sessions[0]?.messages.some((message) => message.id === "msg_while_away") === true,
    );
    // Let the post-reconnect emit/watchdog tick settle: still no history.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(count(server, "getHistory")).toBe(before);
  });

  it("watchdog is lightweight while running, pulls only on mismatch, and stops when hidden or offline", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const store = createAppStore({
      transport: server,
      storage: memoryStorage(),
      runWatchdogIntervalMs: 12,
    });
    stores.push(store);
    await waitFor(() => store.getState().auth === "ready");
    Object.assign(server, {
      getAgentActivity: vi.fn(async () => ({ activity: [] })),
    });
    // Initial refresh already happened before the mock was attached; count from here.
    await waitFor(() => count(server, "listWorks") >= 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const historyBefore = count(server, "getHistory");
    const activityBefore = count(server, "getAgentActivity");
    const worksBefore = count(server, "listWorks");

    store.sendMessage("Long task", session.id);
    await waitFor(() => Boolean(store.getState().sessions[0]?.run));
    const runId = store.getState().sessions[0]!.run!.id;
    server.runStatesSnapshot = {
      at: 1,
      bots: [{ botId: "bot_1", activeRuns: [{ sessionId: session.id, runId }], worksVersion: "1:aa" }],
    };
    await waitFor(() => count(server, "getRunStates") >= 1);
    const checksBefore = count(server, "getRunStates");
    await waitFor(() => count(server, "getRunStates") >= checksBefore + 3);
    // Consistent active run + unchanged Works: no /messages, no full activity.
    expect(count(server, "getHistory")).toBe(historyBefore);
    expect(count(server, "getAgentActivity")).toBe(activityBefore);
    expect(count(server, "listWorks")).toBe(worksBefore);

    // Terminal event was lost: server says settled and Works fingerprint moved.
    server.activeRuns.delete(session.id);
    server.runStatesSnapshot = {
      at: 2,
      bots: [{ botId: "bot_1", activeRuns: [], worksVersion: "2:bb" }],
    };
    await waitFor(() => store.getState().sessions[0]?.run == null, 1000);
    expect(count(server, "getHistory")).toBe(historyBefore + 1);
    expect(count(server, "getAgentActivity")).toBe(activityBefore);
    await waitFor(() => count(server, "listWorks") > worksBefore);
    // Settled: watchdog stops issuing new checks.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const settledChecks = count(server, "getRunStates");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(count(server, "getRunStates")).toBe(settledChecks);
  });

  it("watchdog pauses while hidden and while the socket is closed, and checks once on return", async () => {
    const visibility = visibilityControl("visible");
    try {
      const { server, session } = serverWithBot();
      server.config.autoReply = false;
      const store = createAppStore({
        transport: server,
        storage: memoryStorage(),
        runWatchdogIntervalMs: 15,
      });
      stores.push(store);
      await waitFor(() => store.getState().auth === "ready");
      store.sendMessage("Long task", session.id);
      await waitFor(() => Boolean(store.getState().sessions[0]?.run));
      const runId = store.getState().sessions[0]!.run!.id;
      server.runStatesSnapshot = {
        at: 1,
        bots: [{ botId: "bot_1", activeRuns: [{ sessionId: session.id, runId }], worksVersion: "1:aa" }],
      };
      await waitFor(() => count(server, "getRunStates") >= 2);

      visibility.set("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      const hiddenChecks = count(server, "getRunStates");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(count(server, "getRunStates")).toBe(hiddenChecks);

      // Returning to a still-running visible chat checks immediately once.
      visibility.set("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => count(server, "getRunStates") >= hiddenChecks + 1);
      await waitFor(() => count(server, "getRunStates") >= hiddenChecks + 2);

      // Socket drops: no watchdog while disconnected.
      server.simulateDisconnect();
      await waitFor(() => store.getState().reconnecting === true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const offlineChecks = count(server, "getRunStates");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(count(server, "getRunStates")).toBe(offlineChecks);
      server.simulateReconnect();
      await waitFor(() => store.getState().reconnecting === false);
      await waitFor(() => count(server, "getRunStates") >= offlineChecks + 1);
    } finally {
      visibility.restore();
    }
  });

  it("first screen loads history and activity only for the active bot; other bots are lazy", async () => {
    const { server } = serverWithBot();
    server.bots.push({
      ...server.bots[0]!,
      id: "bot_2",
      name: "Mochi",
    });
    const secondSession = {
      id: "sess_b2",
      botId: "bot_2",
      title: "Second bot chat",
      lastOpenedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    server.sessions.set("bot_2", [secondSession]);
    server.messages.set("sess_b2", []);
    const activityCalls: string[] = [];
    Object.assign(server, {
      getAgentActivity: vi.fn(async (botId: string) => {
        activityCalls.push(botId);
        return { activity: [] };
      }),
    });
    const store = await liveStore(server);
    const histories = server.calls.filter((call) => call.method === "getHistory");
    expect(histories.map((call) => call.args[0])).toEqual(["bot_1"]);
    expect(activityCalls).toEqual(["bot_1"]);
    // Lightweight metadata still covers every bot for run badges.
    expect(server.calls.filter((call) => call.method === "getSessions").map((call) => call.args[0]).sort()).toEqual([
      "bot_1",
      "bot_2",
    ]);
    expect(store.getState().sessions.map((session) => session.id).sort()).toEqual(["sess_1", "sess_b2"]);
    expect(store.getState().sessions.find((session) => session.id === "sess_b2")?.loaded).toBe(false);

    store.selectSession("sess_b2");
    await waitFor(() => store.getState().sessions.find((session) => session.id === "sess_b2")?.loaded === true);
    expect(server.calls.filter((call) => call.method === "getHistory").map((call) => call.args[0])).toEqual([
      "bot_1",
      "bot_2",
    ]);
    await waitFor(() => activityCalls.includes("bot_2"));
  });

  it("caught_up reset clears cursors, refreshes the open chat once per generation, and defers others until opened", async () => {
    const { server } = serverWithBot();
    const second = {
      id: "sess_2",
      botId: "bot_1",
      title: "Older chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    server.sessions.get("bot_1")!.push(second);
    server.messages.set("sess_2", []);
    const store = await liveStore(server);
    store.selectSession("sess_2");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true);
    store.selectSession("sess_1");
    await waitFor(() => store.getState().sessions.find((item) => item.id === "sess_1")?.loaded === true);
    const before1 = count(server, "getHistory", "sess_1");
    const before2 = count(server, "getHistory", "sess_2");

    // Normal caught_up is not a reset: nothing reloads.
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 99,
      resetRequired: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count(server, "getHistory", "sess_1")).toBe(before1);
    expect(count(server, "getHistory", "sess_2")).toBe(before2);

    // Reset: only the active/open chat is refreshed, duplicate frames in the
    // same generation are deduped, and the other loaded chat is merely stale.
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 5,
      resetRequired: true,
      reason: "replay_limit_events",
    });
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 5,
      resetRequired: true,
      reason: "replay_limit_events",
    });
    await waitFor(() => count(server, "getHistory", "sess_1") === before1 + 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(count(server, "getHistory", "sess_1")).toBe(before1 + 1);
    expect(count(server, "getHistory", "sess_2")).toBe(before2);

    // Opening the stale chat fetches its authoritative history exactly once.
    store.selectSession("sess_2");
    await waitFor(() => count(server, "getHistory", "sess_2") === before2 + 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count(server, "getHistory", "sess_2")).toBe(before2 + 1);

    // A null latestSeq (catch_up_unavailable) clears the cursor without a
    // blind numeric advance and still refreshes the open chat.
    const beforeNull = count(server, "getHistory", "sess_2");
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: null,
      resetRequired: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(count(server, "getHistory", "sess_2")).toBe(beforeNull);
  });

  it("F361-2: discards late pre-reset open history for an unloaded session, refetches it, and applies post-reset low-seq events", async () => {
    const { server } = serverWithBot();
    const second = {
      id: "sess_2",
      botId: "bot_1",
      title: "Unloaded chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    server.sessions.get("bot_1")!.push(second);
    server.messages.set("sess_2", []);
    const store = await liveStore(server);
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.loaded).toBe(false);

    const origGetHistory = server.getHistory.bind(server);
    let releasePreReset!: () => void;
    let releasePostReset!: () => void;
    let sess2Calls = 0;
    server.getHistory = async (botId: string, sessionId: string) => {
      if (sessionId !== "sess_2") return origGetHistory(botId, sessionId);
      sess2Calls += 1;
      const callNum = sess2Calls;
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          releasePreReset = resolve;
        });
        return {
          session: second,
          messages: [
            {
              id: "msg_pre_reset_old",
              sessionId: "sess_2",
              role: "assistant",
              text: "Stale pre-reset snapshot",
              createdAt: 1,
            },
          ],
          memoryReceipts: [],
          activeRun: null,
          lastSeq: 200,
          snapshotSeq: 200,
        };
      }
      await new Promise<void>((resolve) => {
        releasePostReset = resolve;
      });
      return {
        session: second,
        messages: [
          {
            id: "msg_post_reset_auth",
            sessionId: "sess_2",
            role: "assistant",
            text: "Authoritative post-reset snapshot",
            createdAt: 2,
          },
        ],
        memoryReceipts: [],
        activeRun: null,
        lastSeq: 10,
        snapshotSeq: 10,
      };
    };

    // 1. User opens unloaded sess_2 -> history call #1 is in flight (loaded === false).
    store.selectSession("sess_2");
    await waitFor(() => sess2Calls === 1);
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.loaded).toBe(false);

    // 2. Server sends caught_up reset (cursor_ahead rollback to latestSeq 10).
    // Even though sess_2 has loaded === false, it is open and must be refetched.
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    await waitFor(() => sess2Calls === 2);

    // 3. Late pre-reset response (#1, lastSeq: 200) resolves first -> MUST be discarded.
    releasePreReset();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const afterLateOld = store.getState().sessions.find((s) => s.id === "sess_2")!;
    expect(afterLateOld.messages.some((m) => m.id === "msg_pre_reset_old")).toBe(false);

    // 4. Authoritative post-reset response (#2, lastSeq: 10) resolves -> applied.
    releasePostReset();
    await waitFor(
      () =>
        store
          .getState()
          .sessions.find((s) => s.id === "sess_2")
          ?.messages.some((m) => m.id === "msg_post_reset_auth") === true,
    );
    expect(
      store
        .getState()
        .sessions.find((s) => s.id === "sess_2")
        ?.messages.map((m) => m.id),
    ).toEqual(["msg_post_reset_auth"]);

    // 5. Post-reset low-seq live event (seq 11 < old 200) MUST NOT be suppressed.
    server.deliverEvent("bot_1", {
      seq: 11,
      botId: "bot_1",
      at: 3,
      type: "session.message",
      sessionId: "sess_2",
      message: {
        id: "msg_post_reset_live",
        sessionId: "sess_2",
        role: "assistant",
        text: "Low-seq post-reset live reply",
        createdAt: 3,
      },
    });
    await waitFor(
      () =>
        store
          .getState()
          .sessions.find((s) => s.id === "sess_2")
          ?.messages.some((m) => m.id === "msg_post_reset_live") === true,
    );
    expect(
      store
        .getState()
        .sessions.find((s) => s.id === "sess_2")
        ?.messages.map((m) => m.id),
    ).toEqual(["msg_post_reset_auth", "msg_post_reset_live"]);
  });

  it("F361-2: discards in-flight watchdog history across reset and applies cursor_ahead rollback + post-reset low-seq events", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const store = createAppStore({
      transport: server,
      storage: memoryStorage(),
      runWatchdogIntervalMs: 12,
    });
    stores.push(store);
    await waitFor(() => store.getState().auth === "ready");

    // Start a run so watchdog triggers a mismatch reload on sess_1.
    store.sendMessage("Run task", session.id);
    await waitFor(() => Boolean(store.getState().sessions[0]?.run));

    const origGetHistory = server.getHistory.bind(server);
    let releaseWatchdog!: () => void;
    let releaseReset!: () => void;
    let intercepted = 0;
    server.getHistory = async (botId: string, sessionId: string) => {
      if (sessionId !== session.id) return origGetHistory(botId, sessionId);
      intercepted += 1;
      const num = intercepted;
      if (num === 1) {
        await new Promise<void>((resolve) => {
          releaseWatchdog = resolve;
        });
        return {
          session,
          messages: [
            {
              id: "msg_watchdog_stale",
              sessionId: session.id,
              role: "assistant",
              text: "Stale watchdog snapshot",
              createdAt: 1,
            },
          ],
          memoryReceipts: [],
          activeRun: null,
          lastSeq: 500,
          snapshotSeq: 500,
        };
      }
      await new Promise<void>((resolve) => {
        releaseReset = resolve;
      });
      return {
        session,
        messages: [
          {
            id: "msg_reset_auth",
            sessionId: session.id,
            role: "assistant",
            text: "Authoritative rolled-back history",
            createdAt: 2,
          },
        ],
        memoryReceipts: [],
        activeRun: null,
        lastSeq: 15,
        snapshotSeq: 15,
      };
    };

    // Trigger watchdog mismatch -> starts in-flight watchdog history (#1).
    server.activeRuns.delete(session.id);
    server.runStatesSnapshot = {
      at: 2,
      bots: [{ botId: "bot_1", activeRuns: [], worksVersion: "1:aa" }],
    };
    await waitFor(() => intercepted === 1);

    // Server rolls back (cursor_ahead to latestSeq 15) while watchdog read is in flight.
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 15,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    await waitFor(() => intercepted === 2);

    // Late watchdog response (#1, lastSeq: 500) resolves -> discarded; does not
    // clear stale or raise includedSeq to 500.
    releaseWatchdog();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(
      store.getState().sessions[0]?.messages.some((m) => m.id === "msg_watchdog_stale"),
    ).toBe(false);

    // Reset response (#2, lastSeq: 15) resolves -> applied and clears stale.
    releaseReset();
    await waitFor(
      () =>
        store.getState().sessions[0]?.messages.some((m) => m.id === "msg_reset_auth") === true,
    );
    expect(store.getState().sessions[0]?.run).toBeNull();

    // Selecting the session again does not re-fetch (staleAfterReset was cleared).
    const callsAfterReset = intercepted;
    store.selectSession(session.id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(intercepted).toBe(callsAfterReset);

    // New post-reset low-seq event (seq 16 < old 500) applies cleanly.
    server.deliverEvent("bot_1", {
      seq: 16,
      botId: "bot_1",
      at: 3,
      type: "session.message",
      sessionId: session.id,
      message: {
        id: "msg_after_rollback",
        sessionId: session.id,
        role: "assistant",
        text: "Applied after rollback",
        createdAt: 3,
      },
    });
    await waitFor(
      () =>
        store.getState().sessions[0]?.messages.some((m) => m.id === "msg_after_rollback") ===
        true,
    );
  });

  it("F361-3: reset refreshes visible non-open active sessions immediately and defers them while hidden until visible or opened", async () => {
    const visibility = visibilityControl("visible");
    try {
      const { server } = serverWithBot();
      server.config.autoReply = false;
      const activeBg = {
        id: "sess_bg_active",
        botId: "bot_1",
        title: "Background active",
        lastOpenedAt: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const idleBg = {
        id: "sess_bg_idle",
        botId: "bot_1",
        title: "Background idle",
        lastOpenedAt: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      server.sessions.get("bot_1")!.push(activeBg, idleBg);
      server.messages.set("sess_bg_active", []);
      server.messages.set("sess_bg_idle", []);

      const store = await liveStore(server);
      // Load both background chats once, then keep sess_1 open.
      store.selectSession("sess_bg_active");
      await waitFor(
        () => store.getState().sessions.find((s) => s.id === "sess_bg_active")?.loaded === true,
      );
      store.selectSession("sess_bg_idle");
      await waitFor(
        () => store.getState().sessions.find((s) => s.id === "sess_bg_idle")?.loaded === true,
      );
      store.selectSession("sess_1");

      // Mark sess_bg_active as having active runtime state while sess_1 stays open.
      const startedAt1 = Date.now();
      server.emit("bot_1", {
        type: "run.started",
        sessionId: "sess_bg_active",
        run: {
          id: "run_bg_1",
          botId: "bot_1",
          sessionId: "sess_bg_active",
          sessionTitle: "Background active",
          sourceSessionId: "sess_bg_active",
          sourceSessionTitle: "Background active",
          status: "running",
          startedAt: startedAt1,
          updatedAt: startedAt1,
        },
      });
      await waitFor(
        () => store.getState().sessions.find((s) => s.id === "sess_bg_active")?.run !== null,
      );

      // 1. Page is VISIBLE: reset refreshes sess_1 (open) AND sess_bg_active
      // (non-open with active state), while skipping sess_bg_idle.
      const beforeOpen = count(server, "getHistory", "sess_1");
      const beforeBgActive = count(server, "getHistory", "sess_bg_active");
      const beforeBgIdle = count(server, "getHistory", "sess_bg_idle");

      server.simulateCaughtUp({
        type: "caught_up",
        botId: "bot_1",
        latestSeq: 20,
        resetRequired: true,
        reason: "replay_limit_events",
      });
      await waitFor(
        () =>
          count(server, "getHistory", "sess_1") === beforeOpen + 1 &&
          count(server, "getHistory", "sess_bg_active") === beforeBgActive + 1,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(count(server, "getHistory", "sess_bg_idle")).toBe(beforeBgIdle);

      // Re-arm active state on sess_bg_active (seq 21 > latestSeq 20) and switch page to HIDDEN.
      const startedAt2 = Date.now();
      server.deliverEvent("bot_1", {
        seq: 21,
        botId: "bot_1",
        at: startedAt2,
        type: "run.started",
        sessionId: "sess_bg_active",
        run: {
          id: "run_bg_2",
          botId: "bot_1",
          sessionId: "sess_bg_active",
          sessionTitle: "Background active",
          sourceSessionId: "sess_bg_active",
          sourceSessionTitle: "Background active",
          status: "running",
          startedAt: startedAt2,
          updatedAt: startedAt2,
        },
      });
      await waitFor(
        () =>
          store.getState().sessions.find((s) => s.id === "sess_bg_active")?.run?.id ===
          "run_bg_2",
      );

      visibility.set("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      const beforeHiddenOpen = count(server, "getHistory", "sess_1");
      const beforeHiddenBgActive = count(server, "getHistory", "sess_bg_active");

      // 2. Page is HIDDEN: reset skips immediate refresh for non-open active
      // sess_bg_active and keeps it stale.
      server.simulateCaughtUp({
        type: "caught_up",
        botId: "bot_1",
        latestSeq: 30,
        resetRequired: true,
        reason: "cursor_ahead",
      });
      await waitFor(() => count(server, "getHistory", "sess_1") === beforeHiddenOpen + 1);
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(count(server, "getHistory", "sess_bg_active")).toBe(beforeHiddenBgActive);

      // 3. Page returns to VISIBLE: stale active sess_bg_active refreshes.
      visibility.set("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(
        () => count(server, "getHistory", "sess_bg_active") === beforeHiddenBgActive + 1,
      );
    } finally {
      visibility.restore();
    }
  });

  it("N367-1: legacy full history rollback with in-flight post-reset live event drops rolled-back messages and keeps the live message", async () => {
    const { server } = serverWithBot();
    server.messages.set("sess_1", [
      { id: "m1", sessionId: "sess_1", role: "user", text: "kept", createdAt: 1 },
      { id: "m_rolled", sessionId: "sess_1", role: "assistant", text: "rolled back", createdAt: 2 },
    ]);
    // Simulate a legacy server that omits all paging fields.
    const originalGetHistory = server.getHistory.bind(server);
    let releaseReset!: () => void;
    const resetGate = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    let holdNext = false;
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      delete response.hasOlder;
      delete response.hasNewer;
      delete response.oldestCursor;
      delete response.newestCursor;
      delete response.coverage;
      if (holdNext) {
        holdNext = false;
        await resetGate;
      }
      return response;
    };

    const store = await liveStore(server);
    expect(store.getState().sessions[0]!.messages.map((m) => m.id)).toEqual(["m1", "m_rolled"]);

    // Roll back server to only m1 and emit cursor_ahead reset while holding getHistory.
    server.messages.set("sess_1", [
      { id: "m1", sessionId: "sess_1", role: "user", text: "kept", createdAt: 1 },
    ]);
    server.historyHighWater = 10;
    holdNext = true;
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    await waitFor(() => holdNext === false);

    // Post-reset live message arrives while authoritative legacy history is in flight.
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_1",
      message: { id: "m_live", sessionId: "sess_1", role: "assistant", text: "post-reset", createdAt: 11 },
      at: 11,
    });
    await waitFor(() =>
      store.getState().sessions[0]!.messages.some((message) => message.id === "m_live"),
    );

    releaseReset();
    await waitFor(() => !store.getState().sessions[0]!.messages.some((m) => m.id === "m_rolled"));
    expect(store.getState().sessions[0]!.messages.map((m) => m.id)).toEqual(["m1", "m_live"]);
  });
});
