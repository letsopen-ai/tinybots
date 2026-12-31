// A sign-in link and a full copy of the data each open the whole account, so
// both ask for a passkey while Require passkey is on. Neither may ever keep out
// an owner who has no passkey yet or lost theirs.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiPasskeyNotice, ApprovalWindowChoice } from "@tinybots/protocol";
import {
  ownerSession,
  proveOwnerAction,
  rawHub,
  resetOwners,
  type OwnerSession,
} from "./approval-helpers";
import { setRequirePasskey } from "./helpers";

const HOST = "owner-actions.example.test";

const ACTIONS = [
  { kind: "device-invite", path: "/api/auth/invites", ok: 201 },
  { kind: "data-export", path: "/api/export", ok: 200 },
] as const;

let owner: OwnerSession;

function post(session: OwnerSession, path: string, body: unknown = {}): Promise<Response> {
  return session.send(path, { method: "POST", body: JSON.stringify(body) });
}

async function errorOf(response: Response): Promise<string> {
  const { error } = (await response.json()) as { error: string | { code: string } };
  return typeof error === "string" ? error : error.code;
}

/** What a refused request must leave behind: no link and no export. */
async function left(): Promise<unknown> {
  return runInDurableObject(rawHub(), (_hub, state) => ({
    invites: state.storage.sql.exec("SELECT code_hash FROM device_invites").toArray().length,
    exports: state.storage.sql
      .exec("SELECT value_json FROM hub_settings WHERE key = '__data_exports'")
      .toArray().length,
  }));
}

async function notices(session: OwnerSession): Promise<ApiPasskeyNotice[]> {
  const response = await session.send("/api/auth/passkeys");
  return ((await response.json()) as { notices: ApiPasskeyNotice[] }).notices;
}

beforeEach(async () => {
  await resetOwners();
  await setRequirePasskey(rawHub(), true);
  await runInDurableObject(rawHub(), (_hub, state) => {
    state.storage.sql.exec("DELETE FROM hub_settings WHERE key = '__data_exports'");
  });
  owner = await ownerSession(HOST, "Mac");
});

describe.each(ACTIONS)("$kind", ({ kind, path, ok }) => {
  const other = ACTIONS.find((action) => action.kind !== kind)!;

  it("needs a passkey answer made for exactly this", async () => {
    const forOther = await proveOwnerAction(owner, owner, other.kind);
    const pairing = (await (
      await post(owner, "/api/auth/access-changes/options", { change: { kind: "pairing-code" } })
    ).json()) as { options: { challenge: string } };
    const check = (await (
      await post(owner, "/api/auth/passkey-changes/options", { change: { kind: "check" } })
    ).json()) as { options: { challenge: string } };
    const phone = await ownerSession(HOST, "Phone", owner.authenticator);
    for (const proof of [
      undefined,
      null,
      "yes",
      {},
      { type: "not_required" },
      { type: "passkey" },
      { type: "delegation", delegationId: "adl_x", challenge: "x", signature: "AAAA" },
      forOther,
      { type: "passkey", response: await owner.answer(pairing.options.challenge) },
      { type: "passkey", response: await owner.answer(check.options.challenge) },
      // Asked for on another device.
      await proveOwnerAction(phone, owner, kind),
    ]) {
      const refused = await post(owner, path, { proof });
      expect(refused.status).toBe(403);
      expect(await errorOf(refused)).toMatch(/^passkey_proof_(required|invalid)$/);
    }
    expect(await left()).toEqual({ invites: 0, exports: 0 });
  });

  it("takes each answer once", async () => {
    const proof = await proveOwnerAction(owner, owner, kind);
    const [one, two] = await Promise.all([post(owner, path, { proof }), post(owner, path, { proof })]);
    const statuses = [one!.status, two!.status].sort();
    expect(statuses).toEqual([ok, 403]);
    await Promise.all([one!.arrayBuffer().catch(() => null), two!.arrayBuffer().catch(() => null)]);
    expect((await post(owner, path, { proof })).status).toBe(403);
  });

  it("stays free with Require passkey off", async () => {
    await setRequirePasskey(rawHub(), false);
    expect(await proveOwnerAction(owner, owner, kind)).toBeUndefined();
    const done = await owner.send(path, { method: "POST" });
    expect(done.status).toBe(ok);
    await done.arrayBuffer();
  });

  it("stays free while there is no passkey, and stops being free with the first one", async () => {
    await resetOwners();
    const first = await ownerSession(HOST, "First browser", null);
    expect(await proveOwnerAction(first, first, kind)).toBeUndefined();
    const done = await post(first, path);
    expect(done.status).toBe(ok);
    await done.arrayBuffer();
    await ownerSession(HOST, "Phone");
    expect((await post(first, path)).status).toBe(403);
  });

  it("refuses a body that is not an object", async () => {
    expect((await owner.send(path, { method: "POST", body: "[]" })).status).toBe(400);
  });
});

describe("a setup link", () => {
  it("cannot invite or export, but can still add its passkey", async () => {
    const setup = await ownerSession(HOST, "Setup link", null, "setup");
    for (const { path } of ACTIONS) expect((await post(setup, path)).status).toBe(403);
    // The way back in does not go through an invite.
    expect((await post(setup, "/api/auth/passkeys/register/options")).status).toBe(200);
  });
});

describe("the old export link", () => {
  it("never downloads anything, whatever the setting", async () => {
    for (const required of [true, false]) {
      await setRequirePasskey(rawHub(), required);
      const response = await owner.send("/api/export");
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(await response.text()).toContain("Reload tinybots");
    }
    expect(await left()).toEqual({ invites: 0, exports: 0 });
  });
});

describe("the notice after an export", () => {
  async function exportOnce(by: OwnerSession): Promise<void> {
    const done = await post(by, "/api/export", {
      proof: await proveOwnerAction(by, owner, "data-export"),
    });
    expect(done.status).toBe(200);
    await done.arrayBuffer();
  }

  it("shows on every device until each one closes it", async () => {
    const phone = await ownerSession(HOST, "Phone", owner.authenticator);
    await exportOnce(phone);
    const [here] = await notices(owner);
    expect(here).toMatchObject({
      kind: "data-export",
      device: { label: "Phone", current: false },
      undo: "none",
      recovery: false,
      passkeyName: null,
    });
    expect(await notices(phone)).toMatchObject([{ kind: "data-export", device: { current: true } }]);
    expect((await post(owner, `/api/auth/passkey-notices/${here!.id}/dismiss`)).status).toBe(200);
    expect(await notices(owner)).toEqual([]);
    expect(await notices(phone)).toHaveLength(1);
    // A new one shows again, and has no Undo to press.
    await exportOnce(phone);
    const [next] = await notices(owner);
    expect(next?.count).toBeUndefined();
    expect(
      (
        await post(owner, "/api/auth/passkey-changes/options", {
          change: { kind: "undo", noticeId: next!.id, passkeyIds: [], deviceIds: [] },
        })
      ).status,
    ).toBe(404);
  });

  it("closes only what was on screen, and counts the rest", async () => {
    await exportOnce(owner);
    const [first] = await notices(owner);
    await exportOnce(owner);
    expect(await notices(owner)).toMatchObject([{ kind: "data-export", count: 2 }]);
    await post(owner, `/api/auth/passkey-notices/${first!.id}/dismiss`);
    const [rest] = await notices(owner);
    expect(rest).toMatchObject({ kind: "data-export" });
    expect(rest?.count).toBeUndefined();
    expect(rest?.id).not.toBe(first!.id);
  });

  it("cannot be written or removed through the settings", async () => {
    await exportOnce(owner);
    const saved = await owner.send("/api/settings/__data_exports", {
      method: "PUT",
      body: JSON.stringify({ value: [] }),
    });
    expect(saved.ok).toBe(false);
    expect(await notices(owner)).toHaveLength(1);
  });
});

describe("asking for the passkey more often", () => {
  const windowOf = async () => (await rawHub().getDevice(owner.deviceId))!.approvalWindow;
  const change = (window: ApprovalWindowChoice) =>
    owner.change({
      kind: "approval-window",
      ...(typeof window === "string" ? { window } : { minutes: window }),
    });
  const shorten = (window: unknown) => post(owner, "/api/auth/approval-window/shorten", { window });

  it.each([
    ["trusted", "session"],
    ["trusted", 0],
    ["session", 15],
    [15, 5],
    [5, 0],
    ["session", 0],
  ] as Array<[ApprovalWindowChoice, ApprovalWindowChoice]>)("from %s to %s is free", async (from, to) => {
    await change(from);
    await runInDurableObject(rawHub(), (_hub, state) => {
      state.storage.sql.exec(
        `INSERT INTO approval_delegations
           (id, device_id, passkey_id, credential_id, public_key, issued_at, expires_at, persistent)
         SELECT 'adl_open', ?, id, credential_id, 'key', 1, NULL, ? FROM passkeys LIMIT 1`,
        owner.deviceId,
        from === "trusted" ? 1 : 0,
      );
    });
    const saved = await shorten(to);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ device: { approvalWindow: to } });
    expect(await windowOf()).toBe(to);
    // The window that was open ends with it.
    expect(await rawHub().usableDelegationIds(owner.deviceId)).toEqual([]);
  });

  it.each([
    [0, 0],
    [0, 5],
    [0, "session"],
    [5, 15],
    [15, 15],
    [15, "session"],
    ["session", "session"],
    ["session", "trusted"],
    [15, "trusted"],
    ["trusted", "trusted"],
  ] as Array<[ApprovalWindowChoice, ApprovalWindowChoice]>)("from %s to %s is refused", async (from, to) => {
    if (from !== (await windowOf())) await change(from);
    const refused = await shorten(to);
    expect(refused.status).toBe(403);
    expect(await errorOf(refused)).toBe("passkey_proof_required");
    expect(await windowOf()).toBe(from);
  });

  it("refuses anything that is not a choice", async () => {
    await change(15);
    for (const window of [undefined, null, -1, 1, "0", "", {}, [0], 999999]) {
      expect((await shorten(window)).status).toBe(400);
    }
    expect(await windowOf()).toBe(15);
  });

  it("changes only the device that asked", async () => {
    const phone = await ownerSession(HOST, "Phone", owner.authenticator);
    await change(15);
    const before = (await rawHub().getDevice(phone.deviceId))!.approvalWindow;
    expect((await shorten(0)).status).toBe(200);
    expect((await rawHub().getDevice(phone.deviceId))!.approvalWindow).toBe(before);
  });
});
