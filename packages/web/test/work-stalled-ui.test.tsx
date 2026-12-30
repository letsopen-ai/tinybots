import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiWorkV2 } from "@tinybots/protocol";
import App from "../src/App";
import { deckStatus } from "../src/components/deck/Deck";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
const MIN = 60_000;

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function makeWork(id: string, overrides: Partial<ApiWorkV2>): ApiWorkV2 {
  const now = Date.now();
  return {
    id,
    botId: "bot_1",
    title: id,
    brief: "Do it.",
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
    currentRunId: null,
    resultSummary: null,
    resultMessageId: null,
    toolRounds: 5,
    chainDepth: 0,
    reportedAt: null,
    createdAt: now - 60 * MIN,
    startedAt: now - 50 * MIN,
    finishedAt: null,
    ...overrides,
  };
}
const lost = () => makeWork("Update guide", { stalled: { reason: "no_run", since: Date.now() - 25 * MIN } });
const question = () =>
  makeWork("Plan launch", {
    state: "needs_you",
    needs: "question",
    stalled: { reason: "question", since: Date.now() - 30 * 60 * MIN },
  });

async function open(works: ApiWorkV2[], where: "deck" | "chat") {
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
    personality: "Fast helper",
    soul: "Be crisp.",
    modelConnectionId: "ai_gateway",
    modelId: "gpt-5",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    workEnabled: true,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "s_a", botId: "bot_1", title: "Release prep", lastOpenedAt: 20, createdAt: 1, updatedAt: 20 },
  ]);
  server.messages.set("s_a", [
    { id: "m_1", sessionId: "s_a", role: "user", text: "Hello", createdAt: 100 },
  ]);
  server.works = works;
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  render(<App store={store} />);
  if (where === "deck") {
    await screen.findByRole("log", { name: "Release prep with Sunny" });
    act(() => store.openDeck("bot_1"));
  }
  return { server, store, user };
}
const names = (card: HTMLElement) =>
  within(card).getAllByRole("button").map((button) => button.textContent);
const calls = (server: FakeLiveServer, method: string) =>
  server.calls.filter((call) => call.method === method).map((call) => call.args);

describe("stalled Work", () => {
  it("U0 does not say at the top that the bot is working on a stalled Work", async () => {
    const { store } = await open([lost()], "deck");
    await screen.findByRole("article", { name: "Stalled: Update guide" });
    const status = () => deckStatus(store.getState(), store.getState().bots[0]!);
    expect(status()).toEqual({ text: "One thing needs you", working: false, mode: "waiting" });
    expect(screen.getByText("One thing needs you")).toBeTruthy();
  });

  it("U1 shows one card per stalled Work, first in the Work section", async () => {
    await open([makeWork("Other", {}), lost(), question()], "deck");
    const card = await screen.findByRole("article", { name: "Stalled: Update guide" });
    expect(within(card).getByText("Stopped before it finished · 25m ago")).toBeTruthy();
    expect(names(card)).toEqual(["Resume", "Open", "Dismiss"]);
    const asked = screen.getByRole("article", { name: "Needs answer: Plan launch" });
    expect(within(asked).getByText(/^Waiting for your answer · /)).toBeTruthy();
    // Only an answer moves a question on.
    expect(names(asked)).toEqual(["Answer", "Dismiss"]);
    const box = screen.getByRole("region", { name: "Work" });
    expect(
      [...box.querySelectorAll("[data-work-id]")].map((row) => row.getAttribute("data-work-id")),
    ).toEqual(["Update guide", "Plan launch", "Other"]);
  });

  it("U1b shows a Work that waits long for an approval or a secret, without Resume", async () => {
    const fixedNow = new Date(2026, 11, 30, 12, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);
    try {
      const since = Date.now() - 2 * 60 * MIN;
      await open(
        [
          makeWork("Send mail", { state: "needs_you", needs: "approval", stalled: { reason: "approval", since } }),
          makeWork("Sign in", { state: "needs_you", needs: "secret", stalled: { reason: "secret", since } }),
        ],
        "deck",
      );
      const approval = await screen.findByRole("article", { name: "Needs approval: Send mail" });
      expect(within(approval).getByText("Waiting for your approval · 2h ago")).toBeTruthy();
      expect(names(approval)).toEqual(["Open", "Dismiss"]);
      const secret = screen.getByRole("article", { name: "Needs secret: Sign in" });
      expect(within(secret).getByText("Waiting for a secret · 2h ago")).toBeTruthy();
      expect(names(secret)).toEqual(["Open", "Dismiss"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("U1c shows how long a Work has gone on without the owner", async () => {
    await open([makeWork("Long job", { toolRounds: 1234, roundsWithoutOwner: 1000 })], "deck");
    expect(await screen.findByText("1000+ rounds since you last wrote")).toBeTruthy();
    expect(screen.queryByText("1234 rounds")).toBeNull();
  });

  it("U2 resumes from the Deck, and the card becomes a normal row", async () => {
    const { server, user } = await open([lost()], "deck");
    await user.click(await screen.findByRole("button", { name: "Resume Update guide" }));
    expect(calls(server, "controlWork")).toEqual([["bot_1", "Update guide", "resume"]]);
    expect(await screen.findByRole("button", { name: "Pause Update guide" })).toBeTruthy();
    expect(screen.queryByRole("article", { name: /Update guide/ })).toBeNull();
    // Focus does not fall back to the page.
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Work"));
  });

  it("U3 dismisses the notice the owner saw", async () => {
    const work = question();
    const { server, user } = await open([work], "deck");
    const { since } = work.stalled!;
    await user.click(await screen.findByRole("button", { name: "Dismiss Plan launch" }));
    expect(calls(server, "dismissWorkStall")).toEqual([["bot_1", "Plan launch", since]]);
    await waitFor(() => expect(screen.queryByRole("article", { name: /Plan launch/ })).toBeNull());
    const box = screen.getByRole("region", { name: "Work" });
    expect(within(box).getByText("Needs answer")).toBeTruthy();
  });

  it("U4 opens the answer box for a question", async () => {
    const { user } = await open([question()], "deck");
    await user.click(await screen.findByRole("button", { name: "Answer Plan launch" }));
    const dialog = await screen.findByRole("dialog", { name: "Plan launch" });
    const field = within(dialog).getByLabelText("Guidance for Plan launch");
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  it("U5 offers Resume, not Pause, in the opened Work", async () => {
    const { server, user } = await open([lost()], "deck");
    await user.click(await screen.findByRole("button", { name: "Open Update guide" }));
    const dialog = await screen.findByRole("dialog", { name: "Update guide" });
    expect(within(dialog).getByText("Stalled")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Pause" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Resume" }));
    expect(calls(server, "controlWork")).toEqual([["bot_1", "Update guide", "resume"]]);
    expect(await within(dialog).findByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("U6 shows the same choices in the chat where the Work began", async () => {
    const { user } = await open([lost(), question()], "chat");
    const card = await screen.findByRole("article", { name: "Work: Update guide" });
    expect(within(card).getByText("Stalled")).toBeTruthy();
    expect(within(card).queryByText("Running")).toBeNull();
    expect(names(card)).toEqual(["Resume", "Open", "Dismiss"]);
    expect(names(screen.getByRole("article", { name: "Work: Plan launch" }))).toEqual([
      "Answer",
      "Dismiss",
    ]);
    await user.click(within(card).getByRole("button", { name: "Dismiss Update guide" }));
    expect(await within(card).findByRole("button", { name: "View Work" })).toBeTruthy();
    expect(within(card).getByText("Running")).toBeTruthy();
  });

  it("U7 says why when it did not work, and keeps the card", async () => {
    const { server, user } = await open([lost()], "deck");
    server.dismissWorkStall = async () => {
      throw new Error("Try again later.");
    };
    await user.click(await screen.findByRole("button", { name: "Dismiss Update guide" }));
    const card = screen.getByRole("article", { name: "Stalled: Update guide" });
    expect((await within(card).findByRole("alert")).textContent).toBe("Try again later.");
    expect(within(card).getByRole<HTMLButtonElement>("button", { name: /Dismiss/ }).disabled).toBe(false);
  });
});
