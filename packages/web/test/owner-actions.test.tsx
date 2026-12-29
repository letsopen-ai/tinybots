// Invites and exports in the app. The Hub half, which decides, is in
// packages/cloud/test/owner-actions.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startAuthentication } from "@simplewebauthn/browser";
import type { ApiPasskeyNotice } from "@tinybots/protocol";
import App from "../src/App";
import { dropApprovalKey } from "../src/lib/approve";
import { LiveApiError, LiveClient } from "../src/lib/live";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/browser")>()),
  browserSupportsWebAuthn: vi.fn(() => true),
  platformAuthenticatorIsAvailable: vi.fn(async () => true),
  startAuthentication: vi.fn(async () => ({ id: "credential-id" })),
}));

const stores: AppStore[] = [];
let saved: string[];

beforeEach(() => {
  saved = [];
  vi.mocked(startAuthentication).mockClear();
  URL.createObjectURL = vi.fn(() => "blob:export");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
});

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  dropApprovalKey();
  vi.restoreAllMocks();
  localStorage.clear();
});

function setup(options: { passkey?: boolean } = {}) {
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
  server.approvalDevice = { id: "dev_self", approvalWindowMinutes: 0 };
  server.passkeys =
    options.passkey === false ? [] : [{ id: "pk_1", name: "Mac", createdAt: 1, lastUsedAt: null }];
  return server;
}

async function open(server: FakeLiveServer) {
  const store = createAppStore({
    transport: server,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  stores.push(store);
  await waitFor(() => expect(store.getState().auth).toBe("ready"));
  await waitFor(() => expect(store.getState().passkeys).toHaveLength(server.passkeys.length));
  return store;
}

function sent(server: FakeLiveServer, method: string): unknown[] {
  return server.calls.filter((call) => call.method === method).map((call) => call.args[0]);
}

const prompts = () => vi.mocked(startAuthentication).mock.calls.length;
const answer = { type: "passkey", response: { id: "credential-id" } };

function closePromptOnce(): void {
  vi.mocked(startAuthentication).mockRejectedValueOnce(
    Object.assign(new Error("closed"), { name: "NotAllowedError" }),
  );
}

describe("an export", () => {
  it("asks for the passkey for exactly this and then saves the file", async () => {
    const server = setup();
    const store = await open(server);
    expect(await store.exportData()).toBeNull();
    expect(sent(server, "beginAccessChange")).toEqual([{ kind: "data-export" }]);
    expect(sent(server, "downloadExport")).toEqual([answer]);
    expect(saved).toEqual(["tinybots-export-2026-12-18.zip"]);
  });

  it("asks nothing with Require passkey off, or while there is no passkey", async () => {
    const off = setup();
    off.requirePasskey = false;
    expect(await (await open(off)).exportData()).toBeNull();
    const none = setup({ passkey: false });
    expect(await (await open(none)).exportData()).toBeNull();
    expect(prompts()).toBe(0);
    expect(saved).toHaveLength(2);
  });

  it("says on the page what went wrong, and lets the owner try again", async () => {
    const server = setup();
    const store = await open(server);
    const user = userEvent.setup();
    render(<App store={store} />);
    store.openAppSettings("export");
    const button = await screen.findByRole("button", { name: "Download export" });
    closePromptOnce();
    await user.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("Nothing was exported.");
    server.config.failExport = true;
    await user.click(screen.getByRole("button", { name: "Download export" }));
    await screen.findByText(/The download didn’t finish/);
    expect(saved).toEqual([]);
    server.config.failExport = false;
    await user.click(screen.getByRole("button", { name: "Download export" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("keeps the server's file name and reports a download that stops half way", async () => {
    const transport = new LiveClient({ baseUrl: "https://hub.example.test" });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("zip", {
        headers: { "content-disposition": 'attachment; filename="tinybots-export-2026-12-18.zip"' },
      }),
    );
    const file = await transport.downloadExport();
    expect(file.fileName).toBe("tinybots-export-2026-12-18.zip");
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("POST");
    const broken = new ReadableStream({
      start: (controller) => controller.error(new Error("gone")),
    });
    fetch.mockResolvedValueOnce(new Response(broken));
    await expect(transport.downloadExport()).rejects.toMatchObject({ status: 0 });
    fetch.mockResolvedValueOnce(
      Response.json({ error: { code: "passkey_proof_required", message: "no" } }, { status: 403 }),
    );
    await expect(transport.downloadExport()).rejects.toBeInstanceOf(LiveApiError);
  });
});

describe("an invite", () => {
  it("asks for the passkey for exactly this", async () => {
    const server = setup();
    const store = await open(server);
    store.createInvite();
    store.createInvite();
    await waitFor(() => expect(store.getState().invite?.url).toContain("/invite#"));
    expect(sent(server, "beginAccessChange")).toEqual([{ kind: "device-invite" }]);
    expect(sent(server, "createInvite")).toEqual([answer]);
  });

  it("makes nothing when the prompt is closed, and works on the next try", async () => {
    const server = setup();
    const store = await open(server);
    closePromptOnce();
    store.createInvite();
    await waitFor(() => expect(prompts()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent(server, "createInvite")).toEqual([]);
    store.createInvite();
    await waitFor(() => expect(store.getState().invite).toBeTruthy());
  });

  it("is free for the first passkey, until another device added one", async () => {
    const server = setup({ passkey: false });
    const store = await open(server);
    store.createInvite();
    await waitFor(() => expect(store.getState().invite).toBeTruthy());
    expect(prompts()).toBe(0);
    server.passkeys = [{ id: "pk_1", name: "Phone", createdAt: 1, lastUsedAt: null }];
    store.createInvite();
    await waitFor(() => expect(sent(server, "createInvite")).toEqual([undefined, undefined, answer]));
  });
});

it("shows an export notice with the device, and no Undo", async () => {
  const server = setup();
  const notice: ApiPasskeyNotice = {
    id: "exp_1",
    kind: "data-export",
    at: Date.now(),
    device: { id: "dev_2", label: "Old tablet", current: false },
    passkeyName: null,
    recovery: false,
    undo: "none",
  };
  server.passkeyNotices = [notice];
  const store = await open(server);
  render(<App store={store} />);
  const shown = await screen.findByRole("region", { name: "Your data was exported" });
  expect(within(shown).getByText(/On “Old tablet”/)).toBeTruthy();
  expect(within(shown).queryByRole("button", { name: "Undo" })).toBeNull();
  expect(within(shown).getByRole("button", { name: "Check devices and passkeys" })).toBeTruthy();
  server.passkeyNotices = [{ ...notice, count: 3 }];
  await store.loadPasskeys();
  await within(shown).findByText(/3 times\. The latest is on “Old tablet”/);
});
