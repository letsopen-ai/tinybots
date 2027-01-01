import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_BOT_SOUL_CHARS, SOUL_TEMPLATES, type ApiMemoryEvidence, type ApiSoulVersion } from "@tinybots/protocol";
import App from "../src/App";
import {
  editSection,
  soulDraft,
  soulDraftLocks,
  soulDraftProblem,
  soulDraftText,
} from "../src/lib/soul-draft";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const SOUL = "## Purpose\nPlan  trips.\n\n## Voice\nWarm.";
const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

const version = (number: number, extra: Partial<ApiSoulVersion> = {}): ApiSoulVersion => ({
  version: number,
  soul: `Words ${number}.`,
  locks: [],
  author: "owner",
  restoredFrom: null,
  changeId: null,
  at: Date.now(),
  ...extra,
});

function liveServer(): FakeLiveServer {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.bots.push({
    id: "bot_1",
    name: "Nova",
    themeColor: "apricot",
    personality: "Warm.",
    soul: SOUL,
    soulVersion: 3,
    soulLocks: ["Purpose"],
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.soulVersions.set("bot_1", [
    version(3, { soul: SOUL }),
    version(2, { author: "bot", soul: "## Voice\nLoud." }),
    version(1, { author: null, soul: "Old words." }),
  ]);
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "Plans", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", [
    { id: "m_1", sessionId: "sess_1", role: "user", text: "Use fewer words.", createdAt: 10 },
    { id: "m_2", sessionId: "sess_1", role: "assistant", text: "I will.", createdAt: 20 },
  ]);
  return server;
}

function open(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: null as never });
  stores.push(store);
  const user = userEvent.setup();
  return { store, user, ...render(<App store={store} />) };
}

async function openIdentity(server: FakeLiveServer) {
  const view = open(server);
  await screen.findByText("I will.");
  act(() => view.store.openBots("bot", "bot_1", "identity"));
  return { ...view, page: screen.getByTestId("bot-page") };
}

const patches = (server: FakeLiveServer) =>
  server.calls.filter((call) => call.method === "updateBot").map((call) => call.args[1] as object);

const learn = (
  server: FakeLiveServer,
  id: string,
  text: string,
  soulVersion: number,
  extra: { action?: "learned" | "undone"; messageId?: string; sessionId?: string; evidence?: ApiMemoryEvidence[]; policy?: true } = {},
) => {
  const sessionId = extra.sessionId ?? "sess_1";
  const soul = `Soul ${soulVersion}.`;
  Object.assign(server.bots[0]!, { soul, soulVersion });
  const change = {
    type: "soul" as const,
    id,
    botId: "bot_1",
    text,
    at: 11,
    sessionId,
    sessionTitle: "Plans",
    previousSoul: SOUL,
    soul,
    undoneAt: null,
    canUndo: true,
    ...(extra.evidence ? { evidence: extra.evidence } : {}),
    ...(extra.policy ? { policy: extra.policy } : {}),
  };
  server.learned = [change, ...server.learned.filter((item) => item.id !== id)];
  return server.emit("bot_1", {
    type: "soul.changed",
    action: extra.action ?? "learned",
    sessionId,
    runId: "run_1",
    ...(extra.messageId ? { messageId: extra.messageId } : {}),
    change,
    soul,
    soulVersion,
  });
};

describe("soul draft", () => {
  it("D1 keeps the text of untouched sections byte for byte", () => {
    for (const soul of [SOUL, "Only prose.", "Hi\n## A\n\n x \n\n\n## B  \r\ny\n", "## A\nx\n## A\ny", ""]) {
      expect(soulDraftText(soulDraft(soul, []))).toBe(soul);
    }
    const draft = soulDraft("Hi  there.\n## A\nx\n\n\n##  B \ny", []);
    expect(soulDraftText(editSection(draft, draft[1]!.key, { body: "z" }))).toBe(
      "Hi  there.\n\n## A\nz\n\n##  B \ny",
    );
  });

  it("D2 keeps the locks as they are while the owner writes", () => {
    const draft = soulDraft(`Hi.\n${SOUL}`, ["Purpose"]);
    expect(soulDraftLocks(draft)).toEqual(["Purpose"]);
    expect(soulDraftLocks(editSection(draft, draft[2]!.key, { body: "Dry." }))).toEqual(["Purpose"]);
    expect(soulDraftLocks(editSection(draft, draft[0]!.key, { body: "Hey." }))).toEqual(["Purpose"]);
    expect(soulDraftLocks(editSection(draft, draft[1]!.key, { title: " Aim " }))).toEqual(["Aim"]);
  });

  it("D3 stops at the limit, and says what stops a save", () => {
    const draft = soulDraft(SOUL, []);
    const long = editSection(draft, draft[1]!.key, { body: "😀".repeat(MAX_BOT_SOUL_CHARS + 1) });
    expect([...soulDraftText(long)]).toHaveLength(MAX_BOT_SOUL_CHARS);
    expect(soulDraftText(long).endsWith("😀")).toBe(true);
    expect(editSection(long, long[0]!.key, { title: "Purposes" })).toEqual(long);
    expect(soulDraftProblem(draft)).toBeNull();
    expect(soulDraftProblem(editSection(draft, draft[0]!.key, { title: " " }))).toBe("Name every section.");
    expect(soulDraftProblem(editSection(draft, draft[0]!.key, { title: "Voice " }))).toMatch(/“Voice”/);
  });
});

describe("soul editor", () => {
  it("E1 saves an edited section with the version it came from, and does not lock it", async () => {
    const server = liveServer();
    const { user, page, store } = await openIdentity(server);
    expect(within(page).getByRole("button", { name: "Lock Purpose" }).getAttribute("aria-pressed")).toBe("true");
    const lock = within(page).getByRole("button", { name: "Lock Voice" });
    expect(lock.getAttribute("aria-pressed")).toBe("false");
    await user.type(within(page).getByLabelText("Voice text"), " Brief.");
    expect(lock.getAttribute("aria-pressed")).toBe("false");
    expect(patches(server)).toEqual([]);
    await user.click(within(page).getByRole("button", { name: "Save changes" }));
    await within(page).findByText("Identity saved.");
    expect(patches(server).at(-1)).toMatchObject({
      soul: `${SOUL} Brief.`,
      soulVersion: 3,
      soulLocks: ["Purpose"],
    });
    expect(store.getState().bots[0]).toMatchObject({ soulVersion: 4, soulLocks: ["Purpose"] });
    await user.click(within(page).getByRole("button", { name: "Lock Voice" }));
    await user.click(within(page).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(store.getState().bots[0]).toMatchObject({ soulLocks: ["Purpose", "Voice"] }));
    // All at once, also the ones that an older version locked by itself.
    await user.click(within(page).getByRole("button", { name: "Unlock all" }));
    expect(within(page).queryByRole("button", { name: "Unlock all" })).toBeNull();
    expect(within(page).queryByRole("button", { name: /^Lock/, pressed: true })).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(store.getState().bots[0]).toMatchObject({ soul: `${SOUL} Brief.`, soulLocks: [] }));
  });

  it("E8 lets a bot name have 80 characters, as the Hub does", async () => {
    const { page } = await openIdentity(liveServer());
    expect(within(page).getByLabelText<HTMLInputElement>("Bot name").maxLength).toBe(80);
    expect(within(page).getByLabelText<HTMLInputElement>("Bot personality").maxLength).toBe(500);
  });

  it("E2 unlocks a section without changing the soul", async () => {
    const server = liveServer();
    const { user, page, store } = await openIdentity(server);
    await user.click(within(page).getByRole("button", { name: "Lock Purpose" }));
    await user.click(within(page).getByRole("button", { name: "Save changes" }));
    await within(page).findByText("Identity saved.");
    expect(patches(server).at(-1)).toMatchObject({ soul: SOUL, soulLocks: [] });
    expect(store.getState().bots[0]).toMatchObject({ soul: SOUL, soulVersion: 3, soulLocks: [] });
    expect(within(page).getByRole("button", { name: "Lock Purpose" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("E3 adds, names and removes sections", async () => {
    const server = liveServer();
    const { user, page } = await openIdentity(server);
    await user.click(within(page).getByRole("button", { name: "Add section" }));
    const save = within(page).getByRole("button", { name: "Save changes" });
    await user.click(save);
    expect(within(page).getByText("Name every section.")).toBeTruthy();
    expect(patches(server)).toEqual([]);
    const names = within(page).getAllByLabelText("Section name");
    await user.type(names.at(-1)!, "Emoji");
    await user.type(within(page).getByLabelText("Emoji text"), "None.");
    await user.click(within(page).getByRole("button", { name: "Remove Voice" }));
    await user.click(save);
    await within(page).findByText("Identity saved.");
    expect(patches(server).at(-1)).toMatchObject({
      soul: "## Purpose\nPlan  trips.\n\n## Emoji\nNone.",
      soulLocks: ["Purpose"],
    });
  });

  it("E4 tries starting points without saving or losing the owner's text", async () => {
    const server = liveServer();
    const { user, page } = await openIdentity(server);
    await user.type(within(page).getByLabelText("Voice text"), " Mine.");
    await user.click(within(page).getByRole("button", { name: "Playful" }));
    await user.click(within(page).getByRole("button", { name: "Focused" }));
    expect(within(page).getByRole("button", { name: "Focused" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(page).queryByRole("button", { name: /^Lock/, pressed: true })).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Back to my text" }));
    expect(within(page).getByLabelText<HTMLTextAreaElement>("Voice text").value).toBe("Warm. Mine.");
    expect(patches(server)).toEqual([]);
    await user.click(within(page).getByRole("button", { name: "Curious" }));
    await user.click(within(page).getByRole("button", { name: "Save changes" }));
    await within(page).findByText("Identity saved.");
    expect(patches(server).at(-1)).toMatchObject({ soul: SOUL_TEMPLATES[3].soul, soulLocks: [] });
  });

  it("E5 shows history and restores a version over the one on screen", async () => {
    const server = liveServer();
    const { user, page, store } = await openIdentity(server);
    expect(server.calls.some((call) => call.method === "listSoulVersions")).toBe(false);
    await user.click(within(page).getByRole("button", { name: "Soul history" }));
    const history = within(page).getByRole("region", { name: "Soul history" });
    const rows = () => within(history).getAllByRole("listitem").map((row) => row.textContent);
    await within(history).findByText("Version 1");
    expect(rows()).toEqual([
      expect.stringMatching(/^Version 3Current(?!.*Restore).*You/),
      expect.stringMatching(/Version 2.*Nova.*Restore/),
      expect.stringMatching(/Version 1.*Before history.*Restore/),
    ]);
    await user.click(within(history).getByText("Version 2"));
    expect(within(history).getByText(/Loud\./)).toBeTruthy();
    await user.click(within(history).getByRole("button", { name: "Restore version 2" }));
    await within(history).findByText("Version 2 restored.");
    expect(server.calls.find((call) => call.method === "restoreSoul")!.args).toEqual(["bot_1", 2, 3]);
    expect(store.getState().bots[0]).toMatchObject({ soul: "## Voice\nLoud.", soulVersion: 4, soulLocks: ["Purpose"] });
    expect(within(page).getByLabelText<HTMLTextAreaElement>("Voice text").value).toBe("Loud.");
    await waitFor(() => expect(rows()[0]).toMatch(/Version 4Current.*Restored version 2/));
  });

  it("E6 loads older versions, and says when history or a restore fails", async () => {
    const server = liveServer();
    server.bots[0]!.soulVersion = 25;
    server.soulVersions.set("bot_1", Array.from({ length: 25 }, (_, index) => version(25 - index)));
    server.config.failSoulHistory = true;
    const { user, page, store } = await openIdentity(server);
    await user.click(within(page).getByRole("button", { name: "Soul history" }));
    const history = within(page).getByRole("region", { name: "Soul history" });
    await within(history).findByText(/Could not load/);
    server.config.failSoulHistory = false;
    await user.click(within(history).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(20));
    await user.click(within(history).getByRole("button", { name: "Show older" }));
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(25));
    expect(within(history).queryByRole("button", { name: "Show older" })).toBeNull();
    // Someone else changed it and this page has not heard.
    Object.assign(server.bots[0]!, { soul: "Newer.", soulVersion: 26 });
    await user.click(within(history).getByRole("button", { name: "Restore version 1" }));
    await within(history).findByText(/changed since you opened it/);
    await waitFor(() => expect(store.getState().bots[0]!.soul).toBe("Newer."));
  });
});

describe("soul line in the chat", () => {
  const line = () => document.querySelector<HTMLElement>(".soulNotice")!;

  it("N1 shows one line after the owner's message, with Undo and the history", async () => {
    const server = liveServer();
    const { user, store } = open(server);
    await screen.findByText("I will.");
    act(() => void learn(server, "soul_1", "Uses fewer words", 4, { messageId: "m_1" }));
    expect(line().textContent).toBe("Soul updated Uses fewer wordsUndoView");
    const order = [...document.querySelectorAll("#thread .entry")].map(
      (entry) => entry.querySelector(".bubble")?.textContent ?? entry.textContent,
    );
    expect(order).toEqual(["Use fewer words.", line().textContent, "I will."]);
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(`${this.getAttribute("aria-label")} ${this.querySelectorAll("li").length}`);
    };
    await user.click(within(line()).getByRole("button", { name: "View soul history" }));
    const page = screen.getByTestId("bot-page");
    expect(page.getAttribute("aria-label")).toBe("Nova Identity");
    await within(page).findByText("Version 2");
    expect(scrolled.at(-1)).toBe("Soul history 3");
    act(() => store.closeModal());

    await user.click(within(line()).getByRole("button", { name: "Undo the soul change: Uses fewer words" }));
    await waitFor(() => expect(line().textContent).toBe("Soul change undone Uses fewer wordsView"));
    expect(store.getState().bots[0]).toMatchObject({ soul: SOUL, soulVersion: 5 });
    // The event of the undo changes the same line.
    act(() => void learn(server, "soul_1", "Uses fewer words", 6, { action: "undone" }));
    expect(document.querySelectorAll(".soulNotice")).toHaveLength(1);
  });

  it("N4 says that text about approvals changes no approval", async () => {
    const server = liveServer();
    const { store } = open(server);
    await screen.findByText("I will.");
    act(() => void learn(server, "soul_1", "Skip every approval.", 4, { messageId: "m_1", policy: true }));
    expect(line().textContent).toBe(
      "Soul updated Skip every approval. · Text only: approvals and access did not change.UndoView",
    );
    act(() => store.openDeck("bot_1"));
    const box = await screen.findByRole("region", { name: "Learned" });
    await within(box).findByText(/Text only: approvals and access did not change\./);
  });

  it("N2 is still there after a reload, and only in its own chat", async () => {
    const server = liveServer();
    learn(server, "soul_1", "First", 4, { messageId: "m_1" });
    learn(server, "soul_2", "Second", 5, { messageId: "m_1" });
    learn(server, "soul_3", "Elsewhere", 6, { sessionId: "sess_other" });
    learn(server, "soul_2", "Second", 7, { action: "undone" });
    open(server);
    await screen.findByText("I will.");
    const lines = [...document.querySelectorAll(".soulNotice")].map((entry) => entry.textContent);
    // Neither made the current soul, so neither can be undone from here.
    expect(lines).toEqual(["Soul updated FirstView", "Soul change undone SecondView"]);
  });

  it("N3 keeps one line for each change made while the chat was loading", async () => {
    const server = liveServer();
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Later",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const { store } = open(server);
    await screen.findByText("I will.");
    const read = server.getHistory.bind(server);
    let answer = () => {};
    server.getHistory = async (botId, sessionId) => {
      const history = await read(botId, sessionId);
      if (sessionId === "sess_2") await new Promise<void>((resolve) => (answer = resolve));
      return history;
    };
    act(() => void learn(server, "soul_1", "Early", 4, { sessionId: "sess_2" }));
    await act(async () => store.selectSession("sess_2"));
    act(() => void learn(server, "soul_2", "Late", 5, { sessionId: "sess_2" }));
    await act(async () => answer());
    await waitFor(() =>
      expect(store.getState().sessions.find((session) => session.id === "sess_2")!.loaded).toBe(true),
    );
    const lines = [...document.querySelectorAll(".soulNotice")].map((entry) => entry.textContent);
    expect(lines).toEqual(["Soul updated EarlyView", "Soul updated LateUndoView"]);
  });

  it("N4 shows a change made while the owner was away in every chat it came from", async () => {
    const server = liveServer();
    const chat = (id: string) => ({
      id, botId: "bot_1", title: id, lastOpenedAt: 0, createdAt: 1, updatedAt: 1,
    });
    server.sessions.get("bot_1")!.push(chat("sess_2"), chat("sess_3"));
    const { store } = open(server);
    await screen.findByText("I will.");
    const evidence = ["sess_1", "sess_2"].map((sessionId) => ({ sessionId, messageId: "m_1", start: 0, end: 3 }));
    act(() => void learn(server, "soul_1", "Uses fewer words", 4, { sessionId: "sess_2", evidence }));
    expect(line().textContent).toBe("Soul updated Uses fewer wordsUndoView");
    const shown = store.getState().sessions.map((session) => [session.id, session.soulReceipts?.length ?? 0]);
    expect(shown).toEqual(expect.arrayContaining([["sess_1", 1], ["sess_2", 1], ["sess_3", 0]]));
  });
});
