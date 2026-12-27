import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiMachine } from "@tinybots/protocol";
import App from "../src/App";
import { ComputerGraphic } from "../src/components/ComputerGraphic";
import { createAppStore, type AppStore } from "../src/lib/store";
import { computerOsBadge } from "../src/lib/selectors";
import { FakeLiveServer } from "./fake-live";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];
const realMatchMedia = window.matchMedia;

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: realMatchMedia,
  });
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

function machine(overrides: Partial<ApiMachine> = {}): ApiMachine {
  return {
    id: "mac_1",
    name: "MacBook Pro",
    state: "active",
    platform: "macos",
    bots: null,
    toolsHash: null,
    tools: [],
    paused: false,
    nodeVersion: "0.2.0",
    online: true,
    lastSeen: Date.now(),
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function serverWithThreeSystems(): FakeLiveServer {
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
    personality: "Warm.",
    soul: "Soul now.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "Chat", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", []);
  server.machines = [
    machine({ id: "mac_1", name: "MacBook Pro", platform: "macos" }),
    machine({ id: "win_1", name: "Studio PC", platform: "windows" }),
    machine({ id: "linux_1", name: "Linux Box", platform: "linux" }),
  ];
  return server;
}

async function openDeck(server: FakeLiveServer) {
  const store = createAppStore({
    transport: server,
    storage: memoryStorage(),
    timing: CURRENT_TIMING_LARGE,
  });
  stores.push(store);
  const user = userEvent.setup();
  render(<App store={store} />);
  await waitFor(() => expect(store.getState().auth).toBe("ready"));
  act(() => store.openDeck("bot_1"));
  await screen.findByRole("region", { name: "Sunny’s Deck" });
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
  return { store, user };
}

function deckTiles() {
  const box = screen.getByRole("region", { name: "Computers" });
  const group = within(box).getByRole("radiogroup", { name: "Computer for Sunny" });
  return { box, group };
}

function tileOrder(group: HTMLElement): string[] {
  return Array.from(group.querySelectorAll(".dkTile b")).map((label) => label.textContent ?? "");
}

function tileElement(radio: HTMLElement): HTMLElement {
  const tile = radio.closest<HTMLElement>(".dkTile");
  if (!tile) throw new Error("Radio is not inside a tile");
  return tile;
}

describe("computer OS badge names", () => {
  it("normalizes macOS, Windows and Linux case-insensitively and omits unknown systems", () => {
    for (const os of ["macos", "macOS", "darwin", "Darwin", "mac", "osx", "OSX"]) {
      expect(computerOsBadge(os)).toBe("macos");
    }
    for (const os of ["windows", "Windows", "win32", "WIN", "win"]) {
      expect(computerOsBadge(os)).toBe("windows");
    }
    expect(computerOsBadge("linux")).toBe("linux");
    expect(computerOsBadge("Linux")).toBe("linux");
    for (const os of ["freebsd", "android", "", "  ", null, undefined]) {
      expect(computerOsBadge(os)).toBeNull();
    }
  });

  it("renders no OS badge for unknown or missing systems", () => {
    const view = render(<ComputerGraphic art="tower" os="FreeBSD" />);
    expect(view.container.querySelector(".dkOsBadge")).toBeNull();
    view.rerender(<ComputerGraphic art="tower" os={null} />);
    expect(view.container.querySelector(".dkOsBadge")).toBeNull();
    view.rerender(<ComputerGraphic art="tower" os="linux" />);
    expect(view.container.querySelector(".dkOsBadge")?.getAttribute("src")).toBe(
      "/assets/computers/os-linux.webp",
    );
  });
});

describe("Deck computer tiles", () => {
  it("keeps the exact tile order when computer #2 or #3 is selected", async () => {
    const { store, user } = await openDeck(serverWithThreeSystems());
    const { group } = deckTiles();
    const expected = [
      "Let Sunny choose",
      "MacBook Pro",
      "Studio PC",
      "Linux Box",
      "No computer",
    ];
    expect(tileOrder(group)).toEqual(expected);

    await user.click(within(group).getByRole("radio", { name: /Studio PC/ }));
    await waitFor(() => expect(store.getState().bots[0]?.pin).toBe("win_1"));
    expect(tileOrder(group)).toEqual(expected);

    await user.click(within(group).getByRole("radio", { name: /Linux Box/ }));
    await waitFor(() => expect(store.getState().bots[0]?.pin).toBe("linux_1"));
    expect(tileOrder(group)).toEqual(expected);
    const radios = within(group).getAllByRole("radio");
    expect(tileElement(radios[3]!).querySelector("b")?.textContent).toBe("Linux Box");
  });

  it("shows the liquid-chrome pin for a selected computer and keeps checkmarks for Let choose and No computer", async () => {
    const { store, user } = await openDeck(serverWithThreeSystems());
    const { group } = deckTiles();

    const auto = tileElement(within(group).getByRole("radio", { name: /Let Sunny choose/ }));
    expect(auto.querySelector(".dkPick svg")).toBeTruthy();
    expect(auto.querySelector(".dkPick img")).toBeNull();

    const third = within(group).getByRole("radio", { name: /Linux Box/ });
    await user.click(third);
    await waitFor(() => expect(store.getState().bots[0]?.pin).toBe("linux_1"));
    const pinned = tileElement(within(group).getByRole("radio", { name: /Pinned for Sunny/ }));
    const pinImage = pinned.querySelector<HTMLImageElement>(".dkPick img");
    expect(pinImage?.getAttribute("src")).toBe("/assets/computers/pin.webp");
    expect(pinned.querySelector(".dkPick svg")).toBeNull();
    expect(tileOrder(group)).toEqual([
      "Let Sunny choose",
      "MacBook Pro",
      "Studio PC",
      "Linux Box",
      "No computer",
    ]);

    await user.click(within(group).getByRole("radio", { name: /^No computer/ }));
    await waitFor(() => expect(store.getState().bots[0]?.computerMode).toBe("none"));
    const none = tileElement(within(group).getByRole("radio", { name: /^No computer/ }));
    expect(none.querySelector(".dkPick svg")).toBeTruthy();
    expect(none.querySelector(".dkPick img")).toBeNull();

    await user.click(within(group).getByRole("radio", { name: /Let Sunny choose/ }));
    await waitFor(() => expect(store.getState().bots[0]?.pin).toBeNull());
    expect(auto.querySelector(".dkPick svg")).toBeTruthy();
    expect(auto.querySelector(".dkPick img")).toBeNull();
  });

  it("puts matching OS badges in the screen corners of individual computer tiles only", async () => {
    await openDeck(serverWithThreeSystems());
    const { box, group } = deckTiles();
    const tile = (name: string) =>
      tileElement(within(group).getByRole("radio", { name: new RegExp(name) }));
    const badge = (name: string) => tile(name).querySelector<HTMLImageElement>(".dkOsBadge");

    expect(badge("MacBook Pro")?.getAttribute("src")).toBe("/assets/computers/os-macos.webp");
    expect(badge("Studio PC")?.getAttribute("src")).toBe("/assets/computers/os-windows.webp");
    expect(badge("Linux Box")?.getAttribute("src")).toBe("/assets/computers/os-linux.webp");
    expect(badge("MacBook Pro")?.getAttribute("data-os")).toBe("macos");
    expect(badge("Studio PC")?.getAttribute("data-os")).toBe("windows");
    expect(badge("Linux Box")?.getAttribute("data-os")).toBe("linux");

    expect(tile("Let Sunny choose").querySelector(".dkOsBadge")).toBeNull();
    expect(tile("No computer").querySelector(".dkOsBadge")).toBeNull();
    expect(box.querySelectorAll(".dkTile .dkOsBadge")).toHaveLength(3);
  });
});

describe("Settings Computers OS badges", () => {
  it("renders the OS badge on every individual computer row", async () => {
    const store = createAppStore({
      transport: serverWithThreeSystems(),
      storage: memoryStorage(),
      timing: CURRENT_TIMING_LARGE,
    });
    stores.push(store);
    render(<App store={store} />);
    await waitFor(() => expect(store.getState().auth).toBe("ready"));
    act(() => store.openAppSettings("computers"));
    const sheet = await screen.findByRole("dialog", { name: "App settings" });
    const rows = within(sheet).getAllByRole("button", { name: /Connected, (macOS|Windows|Linux)/ });
    expect(rows).toHaveLength(3);

    const byOs = new Map(
      rows.map((row) => [
        row.querySelector<HTMLImageElement>(".dkOsBadge")?.getAttribute("data-os"),
        row.querySelector<HTMLImageElement>(".dkOsBadge")?.getAttribute("src"),
      ]),
    );
    expect(byOs.get("macos")).toBe("/assets/computers/os-macos.webp");
    expect(byOs.get("windows")).toBe("/assets/computers/os-windows.webp");
    expect(byOs.get("linux")).toBe("/assets/computers/os-linux.webp");
    for (const row of rows) {
      expect(row.querySelectorAll(".dkOsBadge")).toHaveLength(1);
      expect(row.querySelector(".computerGraphic")).toBeTruthy();
    }
  });
});
