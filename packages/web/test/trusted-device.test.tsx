import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { APPROVAL_WINDOW_TRUSTED, type ApiApproval, type ApprovalWindowChoice } from "@tinybots/protocol";
import App from "../src/App";
import { PasskeyLine } from "../src/components/ApprovalCard";
import { AppStoreContext } from "../src/lib/AppContext";
import {
  approvalWindowEndsAt,
  approvalWindowOpen,
  dropApprovalKey,
  matchApprovalKey,
} from "../src/lib/approve";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeIndexedDB } from "./fake-indexeddb";
import { FakeLiveServer } from "./fake-live";

vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/browser")>()),
  browserSupportsWebAuthn: vi.fn(() => true),
  platformAuthenticatorIsAvailable: vi.fn(async () => true),
  startAuthentication: vi.fn(async () => ({ id: "credential-id" })),
  startRegistration: vi.fn(async () => ({ id: "new-credential" })),
}));

const DEVICE = "dev_self";
const stores: AppStore[] = [];

beforeEach(() => {
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(true);
  vi.mocked(startAuthentication).mockClear();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
  );
});

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  dropApprovalKey();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

function approval(id: string): ApiApproval {
  return {
    id,
    runId: `run_${id}`,
    botId: "bot_1",
    sessionId: "sess_1",
    connectorId: "conn_1",
    connectorName: "Mail",
    toolName: `send_${id}`,
    arguments: { to: "a@example.com" },
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
    resolvedAt: null,
    decision: null,
  } as unknown as ApiApproval;
}

function setup(windowChoice: ApprovalWindowChoice = 5) {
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
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "Hello", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", []);
  server.devices = [
    {
      id: DEVICE,
      label: "This Mac",
      createdAt: 1,
      lastSeenAt: 1,
      revokedAt: null,
      current: true,
      trusted: typeof windowChoice === "string",
    },
    {
      id: "dev_other",
      label: "Work Laptop",
      createdAt: 1,
      lastSeenAt: 1,
      revokedAt: null,
      current: false,
      trusted: true,
    },
  ];
  server.approvalDevice = {
    id: DEVICE,
    approvalWindowMinutes: typeof windowChoice === "number" ? windowChoice : 0,
    approvalWindow: windowChoice,
  };
  server.passkeys = [{ id: "pk_1", name: "Mac", createdAt: 1, lastUsedAt: null }];
  server.approvals.set("one", approval("one"));
  server.approvals.set("two", approval("two"));
  server.approvals.set("three", approval("three"));
  const store = createAppStore({
    transport: server,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  stores.push(store);
  return { server, store };
}

function calls(server: FakeLiveServer, method: string): unknown[][] {
  return server.calls.filter((call) => call.method === method).map((call) => call.args);
}

describe("trusted device UI", () => {
  it("shows the five picker choices, warning line only when selected, and marks trusted devices", async () => {
    const user = userEvent.setup();
    const { server, store } = setup(5);
    render(<App store={store} />);
    await user.click(await screen.findByRole("button", { name: "App settings" }));
    await user.click(await screen.findByRole("button", { name: /Sign-in & security/ }));

    await waitFor(() =>
      expect(screen.getByText("Do not require passkey until logged out")).toBeTruthy(),
    );
    expect(
      screen.queryByText(
        "Anyone using this unlocked device can approve, even after reloading, until you sign out.",
      ),
    ).toBeNull();
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    // Other trusted device is marked from this device.
    expect(screen.getByText("Device · Trusted")).toBeTruthy();
    expect(screen.getByText("This device")).toBeTruthy();

    // Selecting "Do not require passkey until logged out" shows the warning line and marks this device Trusted.
    await user.click(
      screen.getByRole("radio", { name: "Do not require passkey until logged out" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(
          "Anyone using this unlocked device can approve, even after reloading, until you sign out.",
        ),
      ).toBeTruthy(),
    );
    await waitFor(() => expect(screen.getByText("This device · Trusted")).toBeTruthy());
    expect(startAuthentication).toHaveBeenCalledTimes(1);

    // Switching back hides the warning line and removes Trusted.
    await user.click(screen.getByRole("radio", { name: "Once every 5 minutes" }));
    await waitFor(() =>
      expect(
        screen.queryByText(
          "Anyone using this unlocked device can approve, even after reloading, until you sign out.",
        ),
      ).toBeNull(),
    );
    await waitFor(() => expect(screen.getByText("This device")).toBeTruthy());
    expect(calls(server, "shortenApprovalWindow")).toEqual([[5]]);
    expect(startAuthentication).toHaveBeenCalledTimes(1);
  });

  it("requires a fresh passkey from session to trusted and shortens back for free", async () => {
    const fake = new FakeIndexedDB();
    vi.stubGlobal("indexedDB", fake);
    const { server, store } = setup("session");
    const user = userEvent.setup();
    render(<App store={store} />);
    await user.click(await screen.findByRole("button", { name: "App settings" }));
    await user.click(await screen.findByRole("button", { name: /Sign-in & security/ }));
    const legacy = await screen.findByRole<HTMLInputElement>("radio", {
      name: "Until restart or sign-out",
    });
    expect(legacy.checked).toBe(true);
    expect(screen.getByText(/Reloading asks for your passkey again/)).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Do not require passkey until logged out" }));
    await waitFor(() => expect(store.getState().approvalDevice?.approvalWindow).toBe("trusted"));
    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(calls(server, "applyPasskeyChange").at(-1)?.[0]).toEqual({
      kind: "approval-window",
      window: "trusted",
    });
    expect(calls(server, "shortenApprovalWindow")).toEqual([]);
    await act(async () => {
      await store.decideApproval("bot_1", "one", "allow_once");
    });
    expect(fake.records()).toHaveLength(1);
    await user.click(legacy);
    await waitFor(() => expect(store.getState().approvalDevice?.approvalWindow).toBe("session"));
    expect(calls(server, "shortenApprovalWindow")).toEqual([["session"]]);
    expect(startAuthentication).toHaveBeenCalledTimes(2);
    expect(approvalWindowOpen()).toBe(false);
    expect(fake.records()).toHaveLength(0);
    const writes = fake.writes;
    await act(async () => {
      await store.decideApproval("bot_1", "two", "allow_once");
    });
    expect(startAuthentication).toHaveBeenCalledTimes(3);
    expect(approvalWindowOpen()).toBe(true);
    expect(fake.writes).toBe(writes);
    expect(fake.records()).toHaveLength(0);
  });

  it("opens an untimed trusted window, keeps it across reload, and asks again once dropped", async () => {
    const fake = new FakeIndexedDB();
    vi.stubGlobal("indexedDB", fake);
    const { server, store } = setup(APPROVAL_WINDOW_TRUSTED);
    render(<App store={store} />);
    await waitFor(() => expect(store.getState().auth).toBe("ready"));

    // First allow asks for the passkey once and opens a no-expiry trusted window.
    await act(async () => {
      await store.decideApproval("bot_1", "one", "allow_once");
    });
    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(approvalWindowOpen()).toBe(true);
    expect(approvalWindowEndsAt()).toBeNull();
    expect(calls(server, "beginApprovalWindow").at(-1)?.[1]).toBe(APPROVAL_WINDOW_TRUSTED);
    // The trusted key is kept in this device's IndexedDB.
    expect(fake.records()).toHaveLength(1);

    // Second allow reuses the in-memory key without another passkey prompt.
    await act(async () => {
      await store.decideApproval("bot_1", "two", "allow_once");
    });
    expect(startAuthentication).toHaveBeenCalledTimes(1);

    // A reload hydrates the stored trusted key and notifies listeners.
    vi.resetModules();
    const reloaded = await import("../src/lib/approve");
    let notified = 0;
    const unsubscribe = reloaded.subscribeApprovalWindow(() => {
      notified += 1;
    });
    await reloaded.ensureApprovalKeyLoaded();
    expect(reloaded.approvalWindowOpen()).toBe(true);
    expect(reloaded.approvalWindowEndsAt()).toBeNull();
    expect(notified).toBeGreaterThan(0);
    unsubscribe();

    // Dropping the key ends the session and removes the stored record.
    act(() => dropApprovalKey());
    expect(approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(fake.records()).toHaveLength(0));
    act(() => reloaded.dropApprovalKey());

    // The next approval asks for the passkey again and opens a fresh session.
    await act(async () => {
      await store.decideApproval("bot_1", "three", "allow_once");
    });
    expect(startAuthentication).toHaveBeenCalledTimes(2);
    expect(approvalWindowOpen()).toBe(true);
  });

  it("drops the held window key when the server-side window choice changes (catches M14)", async () => {
    const { store } = setup(APPROVAL_WINDOW_TRUSTED);
    render(<App store={store} />);
    await waitFor(() => expect(store.getState().auth).toBe("ready"));
    await act(async () => {
      await store.decideApproval("bot_1", "one", "allow_once");
    });
    expect(approvalWindowOpen()).toBe(true);

    // Same delegation id still present, but approvalWindow changed from "trusted" to 15.
    matchApprovalKey(
      {
        id: DEVICE,
        approvalWindowMinutes: 15,
        approvalWindow: 15,
        windowIds: store.getState().approvalDevice?.windowIds ?? [],
      },
      Date.now(),
    );
    expect(approvalWindowOpen()).toBe(false);
  });

  it("reloads the devices list on passkeys.changed so Trusted updates live", async () => {
    const user = userEvent.setup();
    const { server, store } = setup(5);
    render(<App store={store} />);
    await user.click(await screen.findByRole("button", { name: "App settings" }));
    await user.click(await screen.findByRole("button", { name: /Sign-in & security/ }));
    await waitFor(() => expect(screen.getByText("Device · Trusted")).toBeTruthy());

    // Simulate the other device switching away from "Do not require passkey until logged out".
    const other = server.devices.find((d) => d.id === "dev_other")!;
    other.trusted = false;
    act(() => {
      server.emitApp({ type: "passkeys.changed", at: Date.now() });
    });
    await waitFor(() => expect(screen.queryByText("Device · Trusted")).toBeNull());
  });

  it("shows no countdown on the lock line when trusted window is open and hides it on pairing", async () => {
    const { store } = setup(APPROVAL_WINDOW_TRUSTED);
    const app = render(<App store={store} />);
    await waitFor(() => expect(store.getState().auth).toBe("ready"));
    await act(async () => {
      await store.decideApproval("bot_1", "one", "allow_once");
    });
    app.unmount();

    const { container, rerender } = render(
      <AppStoreContext.Provider value={store}>
        <PasskeyLine />
      </AppStoreContext.Provider>,
    );
    expect(within(container).getByText("No passkey needed on this Mac")).toBeTruthy();
    expect(container.querySelector(".approvalKeyTime")).toBeNull();

    rerender(
      <AppStoreContext.Provider value={store}>
        <PasskeyLine hideWhenOpen />
      </AppStoreContext.Provider>,
    );
    expect(within(container).queryByText(/No passkey needed/)).toBeNull();
  });
});
