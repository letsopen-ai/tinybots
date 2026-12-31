// The browser half of passkey approvals. The Hub half, which decides, is in
// packages/cloud/test/passkey-approvals.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import {
  APPROVAL_WINDOW_TRUSTED,
  approvalArgumentsDigest,
  approvalSignaturePayload,
  type ApiApproval,
  type ApiApprovalProof,
  type ApprovalWindowChoice,
} from "@tinybots/protocol";
import App from "../src/App";
import {
  approvalWindowEndsAt,
  approvalWindowOpen,
  captureApprovalKeyBaseline,
  dropApprovalKey,
  invalidateApprovalKeys,
} from "../src/lib/approve";
import { LiveApiError } from "../src/lib/live";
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
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
const stores: AppStore[] = [];

beforeEach(() => {
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(true);
  vi.mocked(startAuthentication).mockClear();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC);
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

function approval(id: string, args: Record<string, unknown> = { to: "a@example.com" }): ApiApproval {
  return {
    id,
    runId: `run_${id}`,
    botId: "bot_1",
    sessionId: "sess_1",
    connectorId: "conn_1",
    connectorName: "Mail",
    toolName: `send_${id}`,
    arguments: args,
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
    resolvedAt: null,
    decision: null,
  } as unknown as ApiApproval;
}

function setup(windowChoice: ApprovalWindowChoice, ids = ["one", "two"]) {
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
  server.approvalDevice = {
    id: DEVICE,
    approvalWindowMinutes: typeof windowChoice === "number" ? windowChoice : 0,
    approvalWindow: windowChoice,
  };
  server.passkeys = [{ id: "pk_1", name: "Mac", createdAt: 1, lastUsedAt: null }];
  for (const id of ids) server.approvals.set(id, approval(id));
  return server;
}

function open(server: FakeLiveServer) {
  const store = createAppStore({
    transport: server,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  stores.push(store);
  return store;
}

async function ready(store: AppStore): Promise<void> {
  await waitFor(() => expect(store.getState().auth).toBe("ready"));
}

function calls(server: FakeLiveServer, method: string): unknown[][] {
  return server.calls.filter((call) => call.method === method).map((call) => call.args);
}

function prompts(): number {
  return vi.mocked(startAuthentication).mock.calls.length;
}

function installFakeIndexedDB(): FakeIndexedDB {
  const fake = new FakeIndexedDB();
  vi.stubGlobal("indexedDB", fake);
  return fake;
}

function storedRecords(fake: FakeIndexedDB): Array<Record<string, unknown>> {
  return fake.records() as Array<Record<string, unknown>>;
}

function closePromptOnce(): void {
  vi.mocked(startAuthentication).mockRejectedValueOnce(
    Object.assign(new Error("closed"), { name: "NotAllowedError" }),
  );
}

describe("approving with a window", () => {
  it("asks once, then signs exactly what each card shows", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    expect(await store.decideApproval("bot_1", "one", "allow_once")).toBeNull();
    expect(await store.decideApproval("bot_1", "two", "always_allow")).toBeNull();
    expect(prompts()).toBe(1);

    const [publicKey, minutes] = calls(server, "beginApprovalWindow")[0] as [string, number];
    expect(minutes).toBe(5);
    const bytes = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "raw",
      bytes(publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    for (const [, approvalId, decision, proof] of calls(server, "decideApproval") as Array<
      [string, string, "allow_once" | "always_allow", ApiApprovalProof & { type: "delegation" }]
    >) {
      expect(proof.type).toBe("delegation");
      const verify = async (deviceId: string) =>
        crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          bytes(proof.signature),
          approvalSignaturePayload({
            approvalId,
            decision,
            argumentsDigest: await approvalArgumentsDigest({ to: "a@example.com" }),
            delegationId: proof.delegationId,
            deviceId,
          }),
        );
      expect(await verify(DEVICE)).toBe(true);
      expect(await verify("dev_other")).toBe(false);
    }
  });

  it("uses one prompt for two answers given while it is open", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await Promise.all([
      store.decideApproval("bot_1", "one", "allow_once"),
      store.decideApproval("bot_1", "two", "allow_once"),
    ]);
    expect(prompts()).toBe(1);
    expect([...server.approvals.values()].map((entry) => entry.status)).toEqual([
      "approved",
      "approved",
    ]);
  });

  it("keeps the key non-extractable and out of every place that outlives the page", async () => {
    const generate = vi.spyOn(crypto.subtle, "generateKey");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const cookie = vi.spyOn(document, "cookie", "set");
    const posted = vi.spyOn(window, "postMessage");
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const fake = installFakeIndexedDB();
    const channel = vi.fn();
    vi.stubGlobal("BroadcastChannel", channel);
    const saved = vi.fn();
    const server = setup(5);
    const store = createAppStore({
      transport: server,
      storage: { getItem: () => null, setItem: saved, removeItem() {} },
    });
    stores.push(store);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");

    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![1]).toBe(false);
    const pair = (await generate.mock.results[0]!.value) as CryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);
    for (const format of ["pkcs8", "jwk"] as const) {
      await expect(crypto.subtle.exportKey(format, pair.privateKey)).rejects.toThrow();
    }

    // The page may look for another tab's trusted key, but writes nothing.
    expect(fake.writes).toBe(0);
    expect(fake.records()).toHaveLength(0);
    expect(channel).not.toHaveBeenCalled();
    expect(posted).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    const { delegationId, signature } = (calls(server, "decideApproval")[0]![3] ??
      {}) as ApiApprovalProof & { type: "delegation" };
    const kept = JSON.stringify([
      setItem.mock.calls,
      saved.mock.calls,
      cookie.mock.calls,
      { ...localStorage },
      { ...sessionStorage },
      store.getState(),
    ]);
    expect(kept).not.toContain(delegationId);
    expect(kept).not.toContain(signature);
    // The private key itself is never handed to the transport.
    const sent = server.calls.flatMap((call) => call.args);
    expect(sent.some((value) => value instanceof CryptoKey)).toBe(false);
    vi.unstubAllGlobals();
  });

  it("loses the key with the page, so the next approval asks again", async () => {
    const store = open(setup(5));
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(approvalWindowEndsAt()).not.toBeNull();
    vi.resetModules();
    const reloaded = await import("../src/lib/approve");
    expect(reloaded.approvalWindowEndsAt()).toBeNull();
  });

  it.each([
    ["signing out", (store: AppStore) => store.logout()],
    ["changing the setting", (store: AppStore) => store.setApprovalWindow(0)],
    ["removing a passkey", (store: AppStore) => store.removePasskey("pk_1")],
    ["closing the app", async (store: AppStore) => store.destroy()],
  ])("drops the key on %s", async (_name, act) => {
    const store = open(setup(5));
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(approvalWindowEndsAt()).not.toBeNull();
    await act(store);
    expect(approvalWindowEndsAt()).toBeNull();
  });

  it("drops the key when a request finds the sign-in gone", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    server.config.auth401 = true;
    await store.loadDevices();
    expect(approvalWindowEndsAt()).toBeNull();
  });

  it("drops the key when the window ends and asks again after", async () => {
    const store = open(setup(5));
    await ready(store);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await store.decideApproval("bot_1", "one", "allow_once");
    vi.advanceTimersByTime(5 * 60_000 - 2000);
    expect(approvalWindowEndsAt()).not.toBeNull();
    vi.advanceTimersByTime(3000);
    expect(approvalWindowEndsAt()).toBeNull();
    await store.decideApproval("bot_1", "two", "allow_once");
    expect(prompts()).toBe(2);
  });

  it("keeps nothing when the owner signs out while the prompt is open", async () => {
    const store = open(setup(5));
    await ready(store);
    let finish: () => void = () => {};
    vi.mocked(startAuthentication).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ id: "credential-id" } as never);
        }),
    );
    const answer = store.decideApproval("bot_1", "one", "allow_once");
    await waitFor(() => expect(prompts()).toBe(1));
    dropApprovalKey();
    closePromptOnce();
    finish();
    await answer;
    expect(approvalWindowEndsAt()).toBeNull();
  });

  it("drops the key as soon as the Hub no longer lists its window", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    const { delegationId } = calls(server, "decideApproval")[0]![3] as { delegationId: string };
    server.approvalDevice = {
      id: DEVICE,
      approvalWindowMinutes: 5,
      windowIds: [delegationId],
    };
    await store.loadPasskeys();
    expect(approvalWindowEndsAt()).not.toBeNull();

    // Another device removed the passkey behind it.
    server.approvalDevice = { ...server.approvalDevice, windowIds: [] };
    await store.loadPasskeys();
    expect(approvalWindowEndsAt()).toBeNull();
  });

  it("keeps a window that opened while the list was still loading", async () => {
    const server = setup(5);
    server.approvalDevice = { id: DEVICE, approvalWindowMinutes: 5, windowIds: [] };
    const store = open(server);
    await ready(store);
    let answer = () => {};
    server.config.listPasskeysWait = new Promise<void>((resolve) => (answer = resolve));
    // The request starts before opening, even though its wall time is later.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
    const loading = store.loadPasskeys();
    clock.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.decideApproval("bot_1", "one", "allow_once");
    answer();
    await loading;
    expect(approvalWindowEndsAt()).not.toBeNull();
  });

  it("asks once more when the Hub says the window is gone", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    vi.spyOn(server, "decideApproval").mockImplementationOnce(async () => {
      throw new LiveApiError(403, "approval_delegation_invalid", "ended");
    });
    expect(await store.decideApproval("bot_1", "two", "allow_once")).toBeNull();
    expect(prompts()).toBe(2);
    expect(server.approvals.get("two")!.status).toBe("approved");
  });
});


describe("trusted approval key", () => {
  async function saveTrusted(id: string, savedAt = Date.now()) {
    const { saveStoredApprovalKey } = await import("../src/lib/approval-key-store");
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign", "verify",
    ]);
    const record = {
      delegationId: id,
      deviceId: DEVICE,
      savedAt,
      windowChoice: APPROVAL_WINDOW_TRUSTED,
      privateKey: pair.privateKey,
    };
    expect(await saveStoredApprovalKey(record)).toBe(true);
    return record;
  }

  /** Loads the app's modules again as a separate page that shares only IndexedDB and the server. */
  async function loadPage(server: FakeLiveServer) {
    vi.resetModules();
    const approve = await import("../src/lib/approve");
    const hydration = { settled: false };
    void approve.ensureApprovalKeyLoaded().then(() => {
      hydration.settled = true;
    });
    const { createAppStore: createPageStore } = await import("../src/lib/store");
    const store = createPageStore({
      transport: server,
      storage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    stores.push(store);
    return { approve, hydration, store };
  }

  it("keeps legacy session approvals in page memory and prompts again after reload", async () => {
    const fake = installFakeIndexedDB();
    const server = setup("session");
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(approvalWindowOpen()).toBe(true);
    expect(approvalWindowEndsAt()).toBeNull();
    expect(fake.writes).toBe(0);
    expect(fake.records()).toHaveLength(0);
    vi.resetModules();
    const page = await import("../src/lib/approve");
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(false);
    const { createAppStore } = await import("../src/lib/store");
    const next = createAppStore({ transport: server, storage: { getItem: () => null, setItem() {}, removeItem() {} } });
    stores.push(next);
    await ready(next);
    await next.decideApproval("bot_1", "two", "allow_once");
    expect(calls(server, "beginApprovalWindow")).toHaveLength(2);
    expect(fake.writes).toBe(0);
  });

  it("refuses to save or restore legacy session records", async () => {
    const fake = installFakeIndexedDB();
    const record = await saveTrusted("legacy");
    const { saveStoredApprovalKey } = await import("../src/lib/approval-key-store");
    // @ts-expect-error Simulate a pre-upgrade caller.
    expect(await saveStoredApprovalKey({ ...record, windowChoice: "session" })).toBe(false);
    storedRecords(fake)[0]!.windowChoice = "session";
    vi.resetModules();
    const page = await import("../src/lib/approve");
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(fake.records()).toHaveLength(0));
  });

  it.each([true, false])("reconciles future-dated hydration against the latest list (listed %s)", async (listed) => {
    const fake = installFakeIndexedDB();
    await saveTrusted("future", Date.now() + 86_400_000);
    fake.latencyMs = 10;
    vi.resetModules();
    const page = await import("../src/lib/approve");
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(true);
    const device = { id: DEVICE, approvalWindowMinutes: 0, approvalWindow: "trusted" } as const;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const stale = page.beginApprovalDeviceCheck();
    clock.mockRestore();
    const latest = page.beginApprovalDeviceCheck();
    page.matchApprovalKey({ ...device, windowIds: listed ? ["future"] : [] }, latest);
    page.matchApprovalKey({ ...device, windowIds: listed ? [] : ["future"] }, stale);
    expect(page.approvalWindowOpen()).toBe(listed);
    await waitFor(() => expect(fake.records()).toHaveLength(listed ? 1 : 0));
    if (listed) {
      page.matchApprovalKey({ ...device, windowIds: [] }, Date.now() - 1000);
      expect(page.approvalWindowOpen()).toBe(false);
      await waitFor(() => expect(fake.records()).toHaveLength(0));
    }
  });

  it("invalidates only the ids captured before a setting change", async () => {
    const fake = installFakeIndexedDB();
    await saveTrusted("old");
    const baseline = await captureApprovalKeyBaseline();
    await saveTrusted("new");
    await invalidateApprovalKeys(baseline);
    expect(storedRecords(fake)[0]?.delegationId).toBe("new");
    await invalidateApprovalKeys(await captureApprovalKeyBaseline());
    expect(fake.records()).toHaveLength(0);
  });

  it("keeps a later in-memory window when an old baseline is invalidated", async () => {
    const fake = installFakeIndexedDB();
    await saveTrusted("previous");
    const baseline = await captureApprovalKeyBaseline();
    // Another tab drops that key, so this page has to open its own.
    const { deleteStoredApprovalKey } = await import("../src/lib/approval-key-store");
    await deleteStoredApprovalKey("previous");
    const store = open(setup("trusted"));
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    const current = storedRecords(fake)[0]?.delegationId;
    expect(current).toBeTruthy();
    expect(current).not.toBe("previous");
    expect(baseline.delegationIds).toEqual(["previous"]);
    await invalidateApprovalKeys(baseline);
    expect(approvalWindowOpen()).toBe(true);
    expect(storedRecords(fake)[0]?.delegationId).toBe(current);
  });

  it("preserves another tab's new trusted key when a setting response arrives late", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    const apply = server.applyPasskeyChange.bind(server);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(server, "applyPasskeyChange").mockImplementationOnce(async (...args) => {
      const result = await apply(...args);
      await gate;
      return result;
    });
    const pending = store.setApprovalWindow("trusted");
    await waitFor(() => expect(server.approvalDevice?.approvalWindow).toBe("trusted"));
    await saveTrusted("adl_tab_b_new");
    release();
    expect(await pending).toBeNull();
    expect(approvalWindowOpen()).toBe(false);
    expect(storedRecords(fake)[0]?.delegationId).toBe("adl_tab_b_new");
    vi.resetModules();
    const page = await import("../src/lib/approve");
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(true);
  });

  it("stores the trusted key as a non-extractable CryptoKey only in IndexedDB", async () => {
    const fake = installFakeIndexedDB();
    const generate = vi.spyOn(crypto.subtle, "generateKey");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const cookie = vi.spyOn(document, "cookie", "set");
    const posted = vi.spyOn(window, "postMessage");
    const channel = vi.fn();
    vi.stubGlobal("BroadcastChannel", channel);
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const saved = vi.fn();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = createAppStore({
      transport: server,
      storage: { getItem: () => null, setItem: saved, removeItem() {} },
    });
    stores.push(store);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");

    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![1]).toBe(false);
    const pair = (await generate.mock.results[0]!.value) as CryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);

    const records = storedRecords(fake);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.windowChoice).toBe(APPROVAL_WINDOW_TRUSTED);
    expect(record.deviceId).toBe(DEVICE);
    expect(typeof record.delegationId).toBe("string");
    expect(typeof record.savedAt).toBe("number");
    const storedKey = record.privateKey as CryptoKey;
    expect(storedKey).toBeInstanceOf(CryptoKey);
    expect(storedKey.type).toBe("private");
    expect(storedKey.extractable).toBe(false);
    // The fake structured-cloned the key on put, like IndexedDB does.
    expect(storedKey).not.toBe(pair.privateKey);
    for (const format of ["pkcs8", "jwk"] as const) {
      await expect(crypto.subtle.exportKey(format, pair.privateKey)).rejects.toThrow();
      await expect(crypto.subtle.exportKey(format, storedKey)).rejects.toThrow();
    }

    const { delegationId, signature } = calls(server, "decideApproval")[0]![3] as ApiApprovalProof & {
      type: "delegation";
    };
    expect(record.delegationId).toBe(delegationId);
    expect(channel).not.toHaveBeenCalled();
    expect(posted).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    const kept = JSON.stringify([
      setItem.mock.calls,
      saved.mock.calls,
      cookie.mock.calls,
      { ...localStorage },
      { ...sessionStorage },
      store.getState(),
    ]);
    expect(kept).not.toContain(delegationId);
    expect(kept).not.toContain(signature);
    // The private key itself is never handed to the transport.
    const sent = server.calls.flatMap((call) => call.args);
    expect(sent.some((value) => value instanceof CryptoKey)).toBe(false);
  });

  it("hydrates the stored trusted key after a reload and signs without another prompt", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(prompts()).toBe(1);
    const first = calls(server, "decideApproval")[0]![3] as ApiApprovalProof & { type: "delegation" };
    expect(first.type).toBe("delegation");
    expect(storedRecords(fake)).toHaveLength(1);

    store.destroy();
    expect(approvalWindowOpen()).toBe(false);
    expect(storedRecords(fake)).toHaveLength(1);
    // Re-import the modules as a fresh page would, keeping only IndexedDB.
    vi.resetModules();
    const reloadedApprove = await import("../src/lib/approve");
    const notifications: number[] = [];
    const unsubscribe = reloadedApprove.subscribeApprovalWindow(() => {
      notifications.push(Date.now());
    });
    await reloadedApprove.ensureApprovalKeyLoaded();
    expect(reloadedApprove.approvalWindowOpen()).toBe(true);
    expect(reloadedApprove.approvalWindowEndsAt()).toBeNull();
    expect(notifications.length).toBeGreaterThan(0);
    unsubscribe();

    const { createAppStore: createReloadedStore } = await import("../src/lib/store");
    const reloadedStore = createReloadedStore({
      transport: server,
      storage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    stores.push(reloadedStore);
    await ready(reloadedStore);
    await reloadedStore.decideApproval("bot_1", "two", "allow_once");

    expect(prompts()).toBe(1);
    expect(calls(server, "beginApprovalWindow")).toHaveLength(1);
    const second = calls(server, "decideApproval").at(-1)![3] as ApiApprovalProof & {
      type: "delegation";
    };
    expect(second.type).toBe("delegation");
    expect(second.delegationId).toBe(first.delegationId);
    expect(second.signature).not.toBe(first.signature);
    expect(server.approvals.get("two")!.status).toBe("approved");
    reloadedApprove.dropApprovalKey();
  });

  it("signs an access change with the restored trusted key without another prompt", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    const first = calls(server, "decideApproval")[0]![3] as ApiApprovalProof & { type: "delegation" };
    expect(storedRecords(fake)).toHaveLength(1);

    vi.resetModules();
    const reloadedApprove = await import("../src/lib/approve");
    await reloadedApprove.ensureApprovalKeyLoaded();
    const prompt = vi.fn();
    const proof = await reloadedApprove.runAccessChange({
      transport: server,
      change: { kind: "connector-tool", connectorId: "conn_1", tool: "send", mode: "allow" },
      device: () => server.approvalDevice ?? null,
      reloadDevice: async () => undefined,
      prompt,
      send: async (value) => value,
    });
    expect(prompt).not.toHaveBeenCalled();
    expect(prompts()).toBe(1);
    expect(proof).toMatchObject({ type: "delegation", delegationId: first.delegationId });
    expect(calls(server, "beginApprovalWindow")).toHaveLength(1);
    reloadedApprove.dropApprovalKey();
  });

  it("deletes the stored trusted key when dropApprovalKey forgets it", async () => {
    const fake = installFakeIndexedDB();
    const store = open(setup(APPROVAL_WINDOW_TRUSTED));
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(storedRecords(fake)).toHaveLength(1);

    act(() => dropApprovalKey());
    expect(approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
  });

  it.each([
    ["signing out", (store: AppStore) => store.logout()],
    ["changing the setting", (store: AppStore) => store.setApprovalWindow(0)],
    ["removing a passkey", (store: AppStore) => store.removePasskey("pk_1")],
    ["turning off Require passkey", (store: AppStore) => store.setRequirePasskey(false)],
  ])("clears the stored trusted key on %s", async (_name, act) => {
    const fake = installFakeIndexedDB();
    const store = open(setup(APPROVAL_WINDOW_TRUSTED));
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(storedRecords(fake)).toHaveLength(1);

    await act(store);
    expect(approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
  });

  it.each([5, 15] as const)(
    "never stores a %i-minute key and loses it on reload",
    async (minutes) => {
      const fake = installFakeIndexedDB();
      const store = open(setup(minutes));
      await ready(store);
      await store.decideApproval("bot_1", "one", "allow_once");
      expect(approvalWindowEndsAt()).not.toBeNull();
      expect(fake.writes).toBe(0);
      expect(fake.records()).toHaveLength(0);

      vi.resetModules();
      const reloadedApprove = await import("../src/lib/approve");
      await reloadedApprove.ensureApprovalKeyLoaded();
      expect(reloadedApprove.approvalWindowOpen()).toBe(false);
      expect(reloadedApprove.approvalWindowEndsAt()).toBeNull();
      expect(fake.writes).toBe(0);
      expect(fake.records()).toHaveLength(0);
    },
  );

  const brokenIndexedDB: Array<[string, unknown]> = [
    ["unavailable", undefined],
    [
      "throwing on open",
      {
        open: () => {
          throw new Error("blocked");
        },
      },
    ],
    [
      "failing the open request",
      {
        open: () => {
          const request: Record<string, unknown> = {};
          setTimeout(() => {
            request.error = new Error("denied");
            (request.onerror as (() => void) | undefined)?.();
          }, 0);
          return request;
        },
      },
    ],
  ];

  it.each(brokenIndexedDB)(
    "falls back to memory when IndexedDB is %s and approval still works",
    async (_name, idb) => {
      vi.stubGlobal("indexedDB", idb);
      const server = setup(APPROVAL_WINDOW_TRUSTED);
      const store = open(server);
      await ready(store);
      await store.decideApproval("bot_1", "one", "allow_once");
      expect(prompts()).toBe(1);
      expect(approvalWindowOpen()).toBe(true);

      await store.decideApproval("bot_1", "two", "allow_once");
      expect(prompts()).toBe(1);
      expect(server.approvals.get("two")!.status).toBe("approved");
      dropApprovalKey();
      expect(approvalWindowOpen()).toBe(false);
    },
  );

  it("drops a restored trusted key that the Hub's windowIds no longer lists", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(storedRecords(fake)).toHaveLength(1);

    // Another device removed the passkey behind it: the Hub lists no window.
    server.approvalDevice = {
      id: DEVICE,
      approvalWindowMinutes: 0,
      approvalWindow: APPROVAL_WINDOW_TRUSTED,
      windowIds: [],
    };
    fake.latencyMs = 500; // Let the startup list arrive while IndexedDB still loads.
    const { approve: reloadedApprove, hydration, store: reloadedStore } = await loadPage(server);
    await ready(reloadedStore);
    await waitFor(() => expect(reloadedStore.getState().approvalDevice).toBeTruthy());
    expect(hydration.settled).toBe(false);
    fake.latencyMs = 0;

    // The startup list was requested before the key was restored: not proof.
    await reloadedApprove.ensureApprovalKeyLoaded();
    expect(reloadedApprove.approvalWindowOpen()).toBe(true);
    expect(storedRecords(fake)).toHaveLength(1);

    // A list requested after that is.
    await reloadedStore.loadPasskeys();
    expect(reloadedApprove.approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
  });

  it.each([
    [
      "omits the restored key",
      { approvalWindow: APPROVAL_WINDOW_TRUSTED, approvalWindowMinutes: 0, windowIds: [] },
    ],
    [
      "carries the old window setting",
      { approvalWindow: "session", approvalWindowMinutes: 0, windowIds: ["from_other_tab"] },
    ],
  ] as const)(
    "keeps another tab's key when a list from before hydration %s",
    async (_name, snapshot) => {
      const fake = installFakeIndexedDB();
      fake.latencyMs = 500;
      const server = setup(APPROVAL_WINDOW_TRUSTED);
      const { approve: page, hydration, store } = await loadPage(server);
      await ready(store);
      server.approvalDevice = { id: DEVICE, ...snapshot, windowIds: [...snapshot.windowIds] };
      await store.loadPasskeys();

      // Another tab stores its key while this page's startup read is still open.
      fake.latencyMs = 0;
      await saveTrusted("from_other_tab");
      expect(hydration.settled).toBe(false);
      await page.ensureApprovalKeyLoaded();
      expect(page.approvalWindowOpen()).toBe(true);
      expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["from_other_tab"]);

      // The same answer to a request made after the restore does end it.
      await store.loadPasskeys();
      expect(page.approvalWindowOpen()).toBe(false);
      await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
    },
  );

  it("keeps another tab's key when a pre-hydration list reports requirePasskey false", async () => {
    const fake = installFakeIndexedDB();
    fake.latencyMs = 500;
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const { approve: page, hydration, store } = await loadPage(server);
    await ready(store);
    (server as unknown as { requirePasskey: boolean }).requirePasskey = false;
    await store.loadPasskeys();

    // Another tab turned Require passkey back on and saved a trusted key.
    fake.latencyMs = 0;
    await saveTrusted("from_other_tab");
    expect(hydration.settled).toBe(false);
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(true);
    expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["from_other_tab"]);

    // A later list reporting requirePasskey false drops only that delegation.
    await store.loadPasskeys();
    expect(page.approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
  });

  it("re-reads IndexedDB when a key is saved after an in-flight hydration read saw empty", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    let intercepted = false;
    let releaseRead!: () => void;
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let readSawEmpty!: () => void;
    const emptyReadReached = new Promise<void>((resolve) => {
      readSawEmpty = resolve;
    });
    const origOpen = fake.open.bind(fake);
    vi.spyOn(fake, "open").mockImplementation((name, version) => {
      const req = origOpen(name, version);
      const wrapSuccess = (handler: ((event: unknown) => void) | null) => (event: unknown) => {
        const db = req.result;
        if (db && !intercepted) {
          const origTx = db.transaction.bind(db);
          db.transaction = (storeNames, mode) => {
            const tx = origTx(storeNames, mode);
            if (!intercepted && mode === "readonly") {
              intercepted = true;
              const origStore = tx.objectStore.bind(tx);
              tx.objectStore = (storeName) => {
                const store = origStore(storeName);
                const origGet = store.get.bind(store);
                store.get = (key) => {
                  const getReq = origGet(key);
                  let innerSuccess = getReq.onsuccess;
                  Object.defineProperty(getReq, "onsuccess", {
                    get: () => innerSuccess,
                    set: (fn) => {
                      innerSuccess = (ev) => {
                        fn?.(ev);
                        readSawEmpty();
                      };
                    },
                  });
                  return getReq;
                };
                return store;
              };
              let innerComplete = tx.oncomplete;
              Object.defineProperty(tx, "oncomplete", {
                get: () => innerComplete,
                set: (fn) => {
                  innerComplete = (ev) => {
                    void readHeld.then(() => fn?.(ev));
                  };
                },
              });
            }
            return tx;
          };
        }
        handler?.(event);
      };
      let onSuccess = req.onsuccess;
      Object.defineProperty(req, "onsuccess", {
        get: () => onSuccess,
        set: (fn) => {
          onSuccess = wrapSuccess(fn);
        },
      });
      return req;
    });

    const { approve: page, store } = await loadPage(server);
    await ready(store);
    await emptyReadReached;

    // Another tab stores its key after this page's IDB get already returned undefined.
    await saveTrusted("from_other_tab");
    // Approving now overlaps the still-pending empty read.
    const approvalPromise = store.decideApproval("bot_1", "one", "allow_once");
    releaseRead();
    expect(await approvalPromise).toBeNull();
    expect(prompts()).toBe(0);
    expect(page.approvalWindowOpen()).toBe(true);
    const proof = calls(server, "decideApproval").at(-1)![3] as ApiApprovalProof & {
      type: "delegation";
    };
    expect(proof.type).toBe("delegation");
    expect(proof.delegationId).toBe("from_other_tab");
    expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["from_other_tab"]);
  });

  it.each([5, "session", 0] as const)(
    "reloads a stale %s device setting before using or dropping another tab's trusted key",
    async (staleChoice) => {
      const fake = installFakeIndexedDB();
      const server = setup(staleChoice);
      const { approve: page, store } = await loadPage(server);
      await ready(store);
      await page.ensureApprovalKeyLoaded();
      expect(page.approvalWindowOpen()).toBe(false);

      // Another tab switches this device to trusted and saves its key before this tab reloads.
      server.approvalDevice = {
        id: DEVICE,
        approvalWindowMinutes: 0,
        approvalWindow: APPROVAL_WINDOW_TRUSTED,
        windowIds: ["from_other_tab"],
      };
      await saveTrusted("from_other_tab");

      expect(await store.decideApproval("bot_1", "one", "allow_once")).toBeNull();
      expect(prompts()).toBe(0);
      expect(calls(server, "beginApprovalWindow")).toHaveLength(0);
      expect(page.approvalWindowOpen()).toBe(true);
      const proof = calls(server, "decideApproval").at(-1)![3] as ApiApprovalProof & {
        type: "delegation";
      };
      expect(proof.type).toBe("delegation");
      expect(proof.delegationId).toBe("from_other_tab");
      expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["from_other_tab"]);
    },
  );

  it("keeps a key restored while an earlier list was still loading", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const { approve: page, store } = await loadPage(server);
    await ready(store);
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(false);
    server.approvalDevice = { ...server.approvalDevice!, windowIds: [] };
    let answer = () => {};
    server.config.listPasskeysWait = new Promise<void>((resolve) => (answer = resolve));
    const loading = store.loadPasskeys();

    await saveTrusted("from_other_tab");
    await page.ensureApprovalKeyLoaded();
    expect(page.approvalWindowOpen()).toBe(true);
    answer();
    await loading;
    expect(page.approvalWindowOpen()).toBe(true);
    expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["from_other_tab"]);

    server.config.listPasskeysWait = null;
    await store.loadPasskeys();
    expect(page.approvalWindowOpen()).toBe(false);
    await waitFor(() => expect(storedRecords(fake)).toHaveLength(0));
  });

  it("keeps a newer stored trusted key when a delayed delegation response arrives", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = open(server);
    await ready(store);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const finish = server.finishApprovalWindow.bind(server);
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(server, "finishApprovalWindow").mockImplementationOnce(async (...args) => {
      const result = await finish(...args);
      arrived();
      await gate;
      return result;
    });

    const answer = store.decideApproval("bot_1", "one", "allow_once");
    await reached;
    now += 1000;
    await saveTrusted("other_tab", now);
    now += 1000;
    release();
    expect(await answer).toBeNull();
    expect(storedRecords(fake).map((record) => record.delegationId)).toEqual(["other_tab"]);
  });

  it("picks up a key another tab opened after this page loaded without one", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED, ["one", "two"]);
    const tabA = await loadPage(server);
    await tabA.approve.ensureApprovalKeyLoaded();
    expect(tabA.approve.approvalWindowOpen()).toBe(false);
    await ready(tabA.store);

    const tabB = await loadPage(server);
    expect(tabB.approve).not.toBe(tabA.approve);
    await ready(tabB.store);
    await tabB.store.decideApproval("bot_1", "one", "allow_once");
    expect(prompts()).toBe(1);
    expect(storedRecords(fake)).toHaveLength(1);
    const id = storedRecords(fake)[0]!.delegationId;
    expect(tabA.approve.approvalWindowOpen()).toBe(false);

    await tabA.store.decideApproval("bot_1", "two", "allow_once");
    expect(prompts()).toBe(1);
    expect(calls(server, "beginApprovalWindow")).toHaveLength(1);
    expect(tabA.approve.approvalWindowOpen()).toBe(true);
    const proof = calls(server, "decideApproval").at(-1)![3] as ApiApprovalProof & {
      type: "delegation";
    };
    expect(proof.type).toBe("delegation");
    expect(proof.delegationId).toBe(id);
    expect(server.approvals.get("two")!.status).toBe("approved");
    expect(storedRecords(fake).map((record) => record.delegationId)).toEqual([id]);
    tabA.approve.dropApprovalKey();
    tabB.approve.dropApprovalKey();
  });

  it("lets an old drop leave a newer key saved by another tab", async () => {
    const fake = installFakeIndexedDB();
    const {
      deleteStoredApprovalKey,
      loadStoredApprovalKey,
      saveStoredApprovalKey,
    } = await import("../src/lib/approval-key-store");
    const oldPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
    const newPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
    const now = Date.now();
    await saveStoredApprovalKey({
      delegationId: "old",
      deviceId: DEVICE,
      savedAt: now - 1000,
      windowChoice: APPROVAL_WINDOW_TRUSTED,
      privateKey: oldPair.privateKey,
    });
    await saveStoredApprovalKey({
      delegationId: "new",
      deviceId: DEVICE,
      savedAt: now,
      windowChoice: APPROVAL_WINDOW_TRUSTED,
      privateKey: newPair.privateKey,
    });
    // Also an older save finishing late must not replace the newer key.
    await saveStoredApprovalKey({
      delegationId: "old",
      deviceId: DEVICE,
      savedAt: now - 500,
      windowChoice: APPROVAL_WINDOW_TRUSTED,
      privateKey: oldPair.privateKey,
    });
    await deleteStoredApprovalKey("old");
    const record = (await loadStoredApprovalKey()) as { delegationId: string; privateKey: CryptoKey };
    expect(record.delegationId).toBe("new");
    expect(record.privateKey).toBeInstanceOf(CryptoKey);
    expect(record.privateKey.extractable).toBe(false);
    expect(storedRecords(fake)).toHaveLength(1);
  });

  it("replaces a stored trusted key the Hub rejects, prompting once more", async () => {
    const fake = installFakeIndexedDB();
    const server = setup(APPROVAL_WINDOW_TRUSTED);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    expect(prompts()).toBe(1);
    const firstId = storedRecords(fake)[0]!.delegationId as string;

    // The Hub no longer accepts that delegation (for example after a reset).
    vi.spyOn(server, "decideApproval").mockImplementationOnce(async () => {
      throw new LiveApiError(403, "approval_delegation_invalid", "ended");
    });
    await store.decideApproval("bot_1", "two", "allow_once");
    expect(prompts()).toBe(2);
    expect(calls(server, "beginApprovalWindow")).toHaveLength(2);
    const records = storedRecords(fake);
    expect(records).toHaveLength(1);
    expect(records[0]!.delegationId).not.toBe(firstId);
    expect(server.approvals.get("two")!.status).toBe("approved");
  });
});

describe("approving with the passkey every time", () => {
  it("asks for each one and never makes a key", async () => {
    const generate = vi.spyOn(crypto.subtle, "generateKey");
    const server = setup(0);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "allow_once");
    await store.decideApproval("bot_1", "two", "allow_once");
    expect(prompts()).toBe(2);
    expect(generate).not.toHaveBeenCalled();
    expect(approvalWindowEndsAt()).toBeNull();
    expect(calls(server, "beginApprovalWindow")).toEqual([]);
    expect(calls(server, "beginApproval")[0]).toEqual([
      "bot_1",
      "one",
      "allow_once",
      await approvalArgumentsDigest({ to: "a@example.com" }),
    ]);
    expect(calls(server, "decideApproval")[0]![3]).toMatchObject({ type: "passkey" });
  });

  it("denies without a prompt or a proof", async () => {
    const server = setup(5);
    const store = open(server);
    await ready(store);
    await store.decideApproval("bot_1", "one", "deny");
    expect(prompts()).toBe(0);
    expect(calls(server, "decideApproval")).toEqual([["bot_1", "one", "deny", undefined]]);
  });
});

describe("approval cards", () => {
  async function showCards(server: FakeLiveServer) {
    const store = open(server);
    const user = userEvent.setup();
    render(<App store={store} />);
    const card = await screen.findByRole("region", { name: "Approval for Mail send_one" });
    return { store, user, card };
  }

  it("says when the passkey is needed, counts the window down, and names the device", async () => {
    const server = setup(5);
    const { user, card } = await showCards(server);
    expect(within(card).getByText("Needs your passkey")).toBeTruthy();
    const allowed = server.approvals.get("one")!;
    allowed.decidedBy = { deviceId: DEVICE, label: "Safari on Mac", proof: "delegation" };
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    expect(await screen.findByText("Allowed once, from this Mac")).toBeTruthy();
    const other = screen.getByRole("region", { name: "Approval for Mail send_two" });
    expect(within(other).getByText(/No passkey needed on this Mac for/).textContent).toMatch(
      /for (5:00|4:5\d)$/,
    );
    act(() => dropApprovalKey());
    expect(within(other).getByText("Needs your passkey")).toBeTruthy();
  });

  it("names the other device when it answered", async () => {
    const server = setup(5, ["one"]);
    Object.assign(server.approvals.get("one")!, {
      decidedBy: { deviceId: "dev_phone", label: "Safari on iPhone", proof: "passkey" },
    });
    const { user, card } = await showCards(server);
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    expect(await screen.findByText("Allowed once, from Safari on iPhone")).toBeTruthy();
  });

  it("stays pending with a clear message when the prompt is closed", async () => {
    const server = setup(5, ["one"]);
    const { user, card } = await showCards(server);
    closePromptOnce();
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    expect((await within(card).findByRole("alert")).textContent).toBe(
      "The passkey check was closed or timed out. Nothing was allowed; this still waits for you.",
    );
    expect(server.approvals.get("one")!.status).toBe("pending");
    expect(calls(server, "decideApproval")).toEqual([]);
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(server.approvals.get("one")!.status).toBe("approved"));
  });

  it("says why an allow from before passkeys did not run", async () => {
    const server = setup(5, ["one"]);
    server.approvals.set("one", {
      ...approval("one"),
      status: "cancelled",
      decision: "allow_once",
      closedReason: "before-passkeys",
    });
    render(<App store={open(server)} />);
    expect(await screen.findByText(/Allowed before passkeys, so it didn’t run/)).toBeTruthy();
  });

  it("says when the Hub does not accept the check", async () => {
    const server = setup(0, ["one"]);
    server.config.passkeyProofError = { status: 403, code: "approval_proof_invalid" };
    const { user, card } = await showCards(server);
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    expect((await within(card).findByRole("alert")).textContent).toMatch(
      /didn’t work\. Nothing was allowed/,
    );
  });
});

describe("approving from the Deck", () => {
  async function openInbox(server: FakeLiveServer) {
    server.inbox = [
      {
        type: "approval",
        id: "one",
        botId: "bot_1",
        sessionId: "sess_1",
        sessionTitle: "Hello",
        runId: "run_one",
        toolName: "send_one",
        connectorName: "Mail",
        createdAt: 5,
        expiresAt: Date.now() + 86_400_000,
      },
    ];
    const store = open(server);
    render(<App store={store} />);
    await screen.findByRole("log", { name: "Hello with Sunny" });
    act(() => store.openDeck("bot_1"));
    const inbox = await screen.findByRole("region", { name: "Inbox" });
    await within(inbox).findByRole("button", { name: "Allow once" });
    return { inbox: within(inbox), user: userEvent.setup() };
  }

  it("needs the same passkey proof as the chat card", async () => {
    const server = setup(0, ["one"]);
    const { inbox, user } = await openInbox(server);
    expect(inbox.getByText("Needs your passkey")).toBeTruthy();

    closePromptOnce();
    await user.click(inbox.getByRole("button", { name: "Allow once" }));
    expect((await inbox.findByRole("alert")).textContent).toMatch(/Nothing was allowed/);
    expect(calls(server, "decideApproval")).toHaveLength(0);
    expect(inbox.getByRole("heading", { name: "Send one in Mail?" })).toBeTruthy();

    await user.click(inbox.getByRole("button", { name: "Allow once" }));
    expect(await inbox.findByText("Allowed once")).toBeTruthy();
    expect(prompts()).toBe(2);
    const [, , decision, proof] = calls(server, "decideApproval")[0] as unknown[];
    expect(decision).toBe("allow_once");
    expect(proof).toMatchObject({ type: "passkey" });
  });

  it("shares the window with the chat, and denies without a passkey", async () => {
    const server = setup(5, ["one", "two"]);
    const { inbox, user } = await openInbox(server);
    const store = stores.at(-1)!;
    expect(await store.decideApproval("bot_1", "two", "allow_once")).toBeNull();
    expect(await inbox.findByText(/No passkey needed on this Mac/)).toBeTruthy();
    await user.click(inbox.getByRole("button", { name: "Deny" }));
    expect(await inbox.findByText("Denied")).toBeTruthy();
    expect(prompts()).toBe(1);
  });
});

describe("the passkey step after signing in", () => {
  function start(step: "add" | "recover" | "check", withBot = true) {
    const server = setup(5, []);
    server.passkeyStep = step;
    if (step === "add") server.passkeys = [];
    if (!withBot) {
      server.bots = [];
      server.sessions.clear();
    }
    const store = open(server);
    const user = userEvent.setup();
    render(<App store={store} />);
    return { server, store, user };
  }

  it("comes before the first bot and says what is next", async () => {
    const { server, user } = start("add", false);
    await screen.findByRole("heading", { name: "Add your passkey" });
    expect(screen.queryByText("Name your first bot")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Add passkey with Touch ID" }));
    await screen.findByRole("heading", { name: "Passkey added" });
    expect(screen.getByText("You can approve from any device that has it.")).toBeTruthy();
    expect(server.passkeys).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Create your first bot" }));
    await screen.findByText("Name your first bot");
  });

  it("can wait until later, says what that means, and does not come back by itself", async () => {
    const { store, user } = start("add");
    await user.click(await screen.findByRole("button", { name: "Later" }));
    await screen.findByRole("button", { name: /App settings/ });
    await act(() => store.loadPasskeys());
    expect(store.getState().passkeyStep).toBeNull();
    // A pairing code needs the passkey now, so the step is the answer.
    vi.spyOn(FakeLiveServer.prototype, "beginAccessChange").mockRejectedValueOnce(
      new LiveApiError(409, "no_passkey", "no_passkey"),
    );
    store.startPairing();
    await screen.findByRole("heading", { name: "Add your passkey" });
    expect(screen.getByText(/you can chat and say no to your bots, but not yes/)).toBeTruthy();
  });

  it("meets an owner who already has bots on their next open", async () => {
    const { user } = start("add");
    await user.click(await screen.findByRole("button", { name: /Add passkey/ }));
    await user.click(await screen.findByRole("button", { name: "Open tinybots" }));
    await screen.findByRole("button", { name: /App settings/ });
  });

  it("offers other ways after a closed prompt instead of a dead end", async () => {
    vi.mocked(startRegistration).mockRejectedValueOnce(
      Object.assign(new Error("closed"), { name: "NotAllowedError" }),
    );
    const { user } = start("add");
    await user.click(await screen.findByRole("button", { name: /Add passkey/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("cancelled or timed out");
    await user.click(screen.getByRole("button", { name: "Get a link for another device" }));
    await screen.findByText("https://hub.example.test/invite#invite-code");
  });

  it("says plainly when the browser has no passkeys and opens once one exists", async () => {
    vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
    const { server, user } = start("add");
    await screen.findByRole("heading", { name: "This browser can’t add a passkey" });
    expect(screen.getByText(/on your phone or in another browser. A security key/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Get a link for another device" })).toBeTruthy();
    server.passkeyStep = null; // Added on the phone.
    await user.click(screen.getByRole("button", { name: "I added it, check again" }));
    await screen.findByRole("button", { name: /App settings/ });
  });

  it("lets a browser without passkeys in when another device can approve", async () => {
    vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
    const { user } = start("check");
    await screen.findByRole("heading", { name: "This browser can’t use passkeys" });
    // A link needs a passkey now, so whoever lost theirs gets the way that works.
    expect(screen.queryByRole("button", { name: "Get a link for another device" })).toBeNull();
    expect(screen.getByText("pnpm run deploy -- --reset-passkeys")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open tinybots" }));
    await screen.findByRole("button", { name: /App settings/ });
  });

  it("asks an invited device for a passkey it has, then offers to add one here", async () => {
    const { server, user } = start("check");
    closePromptOnce();
    await user.click(await screen.findByRole("button", { name: "Use my passkey" }));
    await screen.findByRole("button", { name: "Open tinybots anyway" });
    await user.click(screen.getByRole("button", { name: "Use my passkey" }));
    await screen.findByRole("heading", { name: "Your passkey works here" });
    server.passkeyConfirm = true;
    await user.click(screen.getByRole("button", { name: "Also add one on this Mac" }));
    await screen.findByRole("heading", { name: "One more tap" });
    expect(server.passkeys).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Confirm with a passkey you have" }));
    await screen.findByRole("heading", { name: "Passkey added" });
    expect(server.passkeys).toHaveLength(2);
  });

  it("lets a setup link add a new passkey or use an old one", async () => {
    const { user } = start("recover");
    await screen.findByRole("heading", { name: "Add a new passkey" });
    await user.click(screen.getByRole("button", { name: "I still have a passkey" }));
    await screen.findByRole("heading", { name: "Check your passkey" });
    await user.click(screen.getByRole("button", { name: "I lost it, add a new one" }));
    await user.click(await screen.findByRole("button", { name: /Add passkey/ }));
    await screen.findByRole("heading", { name: "Passkey added" });
  });
});

describe("the setting for this device", () => {
  async function openSettings(server: FakeLiveServer) {
    const store = open(server);
    const user = userEvent.setup();
    render(<App store={store} />);
    await user.click(await screen.findByRole("button", { name: "App settings" }));
    await user.click(await screen.findByRole("button", { name: /Sign-in & security/ }));
    const group = await screen.findByRole("radiogroup", {
      name: "Ask for my passkey on this Mac",
    });
    return { store, user, group };
  }

  it("offers five choices, and only asking less often needs a passkey", async () => {
    const server = setup(5, []);
    const { store, user, group } = await openSettings(server);
    expect(within(group).getAllByRole("radio")).toHaveLength(5);
    const choice = (name: string) => within(group).getByRole<HTMLInputElement>("radio", { name });
    expect(choice("Once every 5 minutes").checked).toBe(true);
    expect(choice("Until restart or sign-out").checked).toBe(false);
    expect(choice("Do not require passkey until logged out").checked).toBe(false);

    closePromptOnce();
    await user.click(choice("Once every 15 minutes"));
    expect((await screen.findByRole("alert")).textContent).toContain("Nothing changed.");
    expect(choice("Once every 5 minutes").checked).toBe(true);
    expect(calls(server, "applyPasskeyChange")).toEqual([]);

    await user.click(choice("Once every 15 minutes"));
    await waitFor(() => expect(choice("Once every 15 minutes").checked).toBe(true));
    expect(store.getState().approvalDevice?.approvalWindowMinutes).toBe(15);
    expect(calls(server, "beginPasskeyChange").at(-1)).toEqual([
      { kind: "approval-window", minutes: 15 },
    ]);

    const before = prompts();
    await user.click(choice("Every time"));
    await waitFor(() => expect(choice("Every time").checked).toBe(true));
    expect(prompts()).toBe(before);
    expect(calls(server, "shortenApprovalWindow")).toEqual([[0]]);
    expect(store.getState().approvalDevice?.approvalWindowMinutes).toBe(0);
  });

  it("adds a second passkey only after an existing one says yes", async () => {
    const server = setup(5, []);
    server.passkeyConfirm = true;
    const { user } = await openSettings(server);
    await user.click(screen.getByRole("button", { name: "Add passkey" }));
    const confirm = await screen.findByRole("button", { name: "Confirm with a passkey you have" });
    closePromptOnce();
    await user.click(confirm);
    expect((await screen.findByRole("alert")).textContent).toContain("not saved yet");
    expect(server.passkeys).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Confirm with a passkey you have" }));
    await screen.findByText(/Passkey added\. It also works/);
    expect(server.passkeys).toHaveLength(2);
  });
});
