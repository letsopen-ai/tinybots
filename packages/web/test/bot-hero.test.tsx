import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_IDS } from "../../../crates/tinybots-node/ui/bot-actor.js";
import App from "../src/App";
import { BotActor } from "../src/components/BotActor";
import { pickRandomBotId, readLastBotId } from "../src/lib/last-bot";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const KEY = "tinybots.lastBotAvatar";
const stores: AppStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server });
  stores.push(store);
  return { store, ...render(<App store={store} />) };
}

function serverWithBot() {
  const server = new FakeLiveServer();
  server.bots.push({
    id: "bot_1",
    name: "Sunny",
    themeColor: "honey",
    personality: "Warm",
    soul: "Sunny",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "One", lastOpenedAt: 2, createdAt: 1, updatedAt: 1 },
    { id: "sess_2", botId: "bot_1", title: "Two", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", []);
  server.messages.set("sess_2", []);
  return server;
}

const actor = (container: HTMLElement, selector: string) =>
  container.querySelector(`${selector} .botActor`);

describe("large bot character on gate and loading states", () => {
  it("only trusts the six known ids from storage", () => {
    expect(readLastBotId()).toBe("mint-deep");
    localStorage.setItem(KEY, "../evil");
    expect(readLastBotId()).toBe("mint-deep");
    localStorage.setItem(KEY, "blossom");
    expect(readLastBotId()).toBe("blossom");
  });

  it("picks uniformly across all six color ids and clamps invalid random values", () => {
    const picked = BOT_IDS.map((_, index) => pickRandomBotId(() => (index + 0.5) / BOT_IDS.length));
    expect(picked).toEqual(BOT_IDS);
    expect(pickRandomBotId(() => 0)).toBe(BOT_IDS[0]);
    expect(pickRandomBotId(() => 0.999999)).toBe(BOT_IDS[BOT_IDS.length - 1]);
    expect(pickRandomBotId(() => 1)).toBe(BOT_IDS[BOT_IDS.length - 1]);
    expect(pickRandomBotId(() => -0.5)).toBe(BOT_IDS[0]);
    expect(pickRandomBotId(() => Number.NaN)).toBe("mint-deep");
    expect(pickRandomBotId(() => Number.POSITIVE_INFINITY)).toBe("mint-deep");
    for (let i = 0; i < 20; i += 1) {
      expect(BOT_IDS).toContain(pickRandomBotId());
    }
  });

  it("picks a random bot while the app boots instead of the remembered bot, then remembers the active bot", async () => {
    localStorage.setItem(KEY, "citron");
    vi.spyOn(Math, "random").mockReturnValue(5.5 / BOT_IDS.length);
    const view = renderLive(serverWithBot());
    expect(screen.getByText("Loading tinybots…")).toBeTruthy();
    expect(actor(view.container, ".bootActor")?.getAttribute("data-bot")).toBe("blossom");
    expect(actor(view.container, ".bootActor")?.getAttribute("data-mode")).toBe("working");
    await screen.findByRole("button", { name: "App settings" });
    expect(localStorage.getItem(KEY)).toBe("honey");
  });

  it("keeps the randomly picked boot bot stable across re-renders and boot error", async () => {
    vi.spyOn(Math, "random")
      .mockReturnValueOnce(1.5 / BOT_IDS.length)
      .mockReturnValue(4.5 / BOT_IDS.length);
    let rejectBoot!: (error: Error) => void;
    const server = new FakeLiveServer();
    server.getBots = () =>
      new Promise<never>((_, reject) => {
        rejectBoot = reject;
      });
    const view = renderLive(server);
    expect(screen.getByText("Loading tinybots…")).toBeTruthy();
    expect(actor(view.container, ".bootActor")?.getAttribute("data-bot")).toBe("obsidian");
    expect(actor(view.container, ".bootActor")?.getAttribute("data-mode")).toBe("working");

    act(() => view.store.setToast("Checking connection…"));
    expect(actor(view.container, ".bootActor")?.getAttribute("data-bot")).toBe("obsidian");

    act(() => rejectBoot(new Error("Offline")));
    await screen.findByText("Can’t reach tinybots");
    expect(actor(view.container, ".bootActor")?.getAttribute("data-bot")).toBe("obsidian");
    expect(actor(view.container, ".bootActor")?.getAttribute("data-mode")).toBe("idle");

    view.unmount();
    const secondView = renderLive(serverWithBot());
    expect(actor(secondView.container, ".bootActor")?.getAttribute("data-bot")).toBe("honey");
  });

  it("shows an idle character on the sign-in page", async () => {
    localStorage.setItem(KEY, "citron");
    const server = new FakeLiveServer();
    server.config.auth401 = true;
    const view = renderLive(server);
    await screen.findByText("Sign in to tinybots");
    expect(actor(view.container, ".signInActor")?.getAttribute("data-bot")).toBe("citron");
    expect(actor(view.container, ".signInActor")?.getAttribute("data-mode")).toBe("idle");
  });

  it("shows the bot working while an opened chat loads", async () => {
    const server = serverWithBot();
    const view = renderLive(server);
    await screen.findByRole("button", { name: "App settings" });
    server.getHistory = () => new Promise<never>(() => undefined);
    view.store.selectSession("sess_2");
    await screen.findByText("Loading chat…");
    const loading = actor(view.container, ".chatLoadingActor");
    expect(loading?.getAttribute("data-bot")).toBe("honey");
    expect(loading?.getAttribute("data-mode")).toBe("working");
    expect(view.container.querySelector(".emptyThreadActor")).toBeNull();
  });
});

describe("bot character on empty states and settings", () => {
  it("animates the bot on an empty routines page and follows a theme change", async () => {
    const view = renderLive(serverWithBot());
    await screen.findByRole("button", { name: "App settings" });
    act(() => view.store.openBots("bot", "bot_1", "routines"));
    await screen.findByText("No routines for Sunny yet.");
    expect(actor(document.body, ".mascotMomentActor")?.getAttribute("data-mode")).toBe("idle");

    act(() => view.store.openBots("bot", "bot_1", "identity"));
    const preview = () => actor(document.body, ".botPagePreviewActor")?.getAttribute("data-bot");
    await waitFor(() => expect(preview()).toBe("honey"));
    act(() => view.store.setTheme("bot_1", "obsidian"));
    expect(preview()).toBe("obsidian");
  });
});

describe("BotActor A/B variant selection", () => {
  it("keeps the rolled variant stable across re-renders, re-rolls on state change or fresh mount, and preserves static fallbacks", () => {
    const rolls = [0.8, 0.2, 0.75];
    const random = vi.fn(() => rolls.shift() ?? 0.1);

    const view = render(<BotActor botId="mint-deep" mode="idle" random={random} />);
    const actorEl = () => view.container.querySelector(".botActor");
    const animSrc = () => view.container.querySelector(".botActor picture img")?.getAttribute("src");
    const reducedSrc = () =>
      view.container.querySelector(".botActor picture source")?.getAttribute("srcset");
    const stillSrc = () => view.container.querySelector(".botActor img.baStill")?.getAttribute("src");

    expect(actorEl()?.getAttribute("data-variant")).toBe("b");
    expect(animSrc()).toBe("/assets/bots/mint-deep/idle-v2.webp");
    expect(reducedSrc()).toBe("/assets/bots/mint-deep/idle-static.webp");
    expect(stillSrc()).toBe("/assets/bots/mint-deep/idle-static.webp");
    expect(random).toHaveBeenCalledTimes(1);

    // Unrelated re-renders (className / size / inline RNG closure) keep the chosen variant stable.
    view.rerender(<BotActor botId="mint-deep" mode="idle" size={96} className="extra" random={random} />);
    expect(actorEl()?.getAttribute("data-variant")).toBe("b");
    expect(animSrc()).toBe("/assets/bots/mint-deep/idle-v2.webp");
    expect(random).toHaveBeenCalledTimes(1);

    // Transitioning to a new state rolls a fresh variant.
    view.rerender(<BotActor botId="mint-deep" mode="working" size={96} className="extra" random={random} />);
    expect(actorEl()?.getAttribute("data-variant")).toBe("a");
    expect(animSrc()).toBe("/assets/bots/mint-deep/working.webp");
    expect(reducedSrc()).toBe("/assets/bots/mint-deep/working-static.webp");
    expect(stillSrc()).toBe("/assets/bots/mint-deep/working-static.webp");
    expect(random).toHaveBeenCalledTimes(2);

    // A fresh mount rolls independently.
    view.unmount();
    const remount = render(<BotActor botId="mint-deep" mode="working" random={random} />);
    expect(remount.container.querySelector(".botActor")?.getAttribute("data-variant")).toBe("b");
    expect(remount.container.querySelector(".botActor picture img")?.getAttribute("src")).toBe(
      "/assets/bots/mint-deep/working-v2.webp",
    );
    expect(random).toHaveBeenCalledTimes(3);
  });
});
