import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiHistory } from "@tinybots/protocol";
import worker, { BotDO, HubDO } from "../src/index";
import type { Env } from "../src/env";
import { sha256Hex } from "../src/auth/crypto";
import { HUB_INSTANCE_NAME } from "../src/auth/session";
import { hubStub } from "./helpers";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `198.51.101.${(ipCounter % 200) + 1}`;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    HUB: env.HUB,
    BOT: env.BOT,
    FILE_RELAY: env.FILE_RELAY,
    ASSETS: env.ASSETS,
    PUBLIC_HOST: "hub.example.test",
    SESSION_SIGNING_KEY: "test-session-signing-key",
    CONNECTOR_MASTER_KEY: "test-connector-master-key",
    BOOTSTRAP_CODE_HASH: "unset",
    ...overrides,
  };
}

async function resetMainHub(): Promise<void> {
  const stub = env.HUB.get(env.HUB.idFromName(HUB_INSTANCE_NAME));
  await stub.listDevices();
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM devices");
    sql.exec("DELETE FROM device_invites");
    sql.exec("DELETE FROM hub_settings WHERE key = '__bootstrap_code_claimed'");
  });
}

function makeRequest(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    headers?: Record<string, string>;
    host?: string;
    ip?: string;
  } = {},
): Request {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers = new Headers(options.headers);
  const host = options.host ?? "hub.example.test";
  if (options.cookie) {
    headers.set("cookie", options.cookie);
  }
  headers.set("cf-connecting-ip", options.ip ?? nextIp());
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    !headers.has("origin") &&
    options.host === undefined
  ) {
    headers.set("origin", `https://${host}`);
  }
  return new Request(`https://${host}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function callWorker(testEnv: Env, request: Request): Promise<Response> {
  return worker.fetch!(
    request as unknown as Parameters<NonNullable<typeof worker.fetch>>[0],
    testEnv,
    ctx,
  );
}

function cookieFrom(response: Response): string | null {
  const header = response.headers.get("set-cookie");
  if (!header) return null;
  return header.split(";")[0] ?? null;
}

async function signIn(code: string): Promise<{ testEnv: Env; cookie: string; deviceId: string }> {
  const testEnv = makeEnv({ BOOTSTRAP_CODE_HASH: await sha256Hex(code) });
  const response = await callWorker(
    testEnv,
    makeRequest("/api/auth/bootstrap", {
      body: { code, label: "RPC Test Phone" },
    }),
  );
  expect(response.status).toBe(200);
  const cookie = cookieFrom(response);
  expect(cookie).toBeTruthy();
  const body = (await response.json()) as { device: { id: string } };
  return { testEnv, cookie: cookie!, deviceId: body.device.id };
}

async function createBotAndSessionViaApi(
  testEnv: Env,
  cookie: string,
  botName: string,
  sessionTitle = "Chat",
): Promise<{ botId: string; sessionId: string }> {
  const botResp = await callWorker(
    testEnv,
    makeRequest("/api/bots", {
      method: "POST",
      cookie,
      body: { name: botName },
    }),
  );
  expect(botResp.status).toBe(201);
  const { bot } = (await botResp.json()) as { bot: { id: string } };

  const sessionResp = await callWorker(
    testEnv,
    makeRequest(`/api/bots/${bot.id}/sessions`, {
      method: "POST",
      cookie,
      body: { title: sessionTitle },
    }),
  );
  expect(sessionResp.status).toBe(201);
  const { session } = (await sessionResp.json()) as { session: { id: string } };
  return { botId: bot.id, sessionId: session.id };
}

type CounterMethod =
  | "getDeviceByTokenHash"
  | "getBot"
  | "getSession"
  | "getBotAndSession"
  | "listApprovals"
  | "listSecretRequests"
  | "getSessionPending"
  | "getHistory"
  | "setSessionPresence";

function instrumentRpcMethods(): {
  counts: Record<CounterMethod, number>;
  total: () => number;
  reset: () => void;
  restore: () => void;
} {
  const hubMethods = [
    "getDeviceByTokenHash",
    "getBot",
    "getSession",
    "getBotAndSession",
    "listApprovals",
    "listSecretRequests",
    "getSessionPending",
  ] as const;
  const botMethods = ["getHistory", "setSessionPresence"] as const;

  const counts: Record<CounterMethod, number> = {
    getDeviceByTokenHash: 0,
    getBot: 0,
    getSession: 0,
    getBotAndSession: 0,
    listApprovals: 0,
    listSecretRequests: 0,
    getSessionPending: 0,
    getHistory: 0,
    setSessionPresence: 0,
  };

  const originals: Array<{
    proto: Record<string, unknown>;
    name: string;
    fn: unknown;
  }> = [];

  const wrap = (proto: Record<string, unknown>, name: CounterMethod) => {
    const orig = proto[name];
    if (typeof orig !== "function") {
      throw new Error(`Expected ${name} to be a function on prototype`);
    }
    originals.push({ proto, name, fn: orig });
    proto[name] = function (this: unknown, ...args: unknown[]) {
      counts[name] += 1;
      return (orig as (...a: unknown[]) => unknown).apply(this, args);
    };
  };

  for (const name of hubMethods) {
    wrap(HubDO.prototype as unknown as Record<string, unknown>, name);
  }
  for (const name of botMethods) {
    wrap(BotDO.prototype as unknown as Record<string, unknown>, name);
  }

  return {
    counts,
    total: () => Object.values(counts).reduce((sum, value) => sum + value, 0),
    reset: () => {
      for (const key of Object.keys(counts) as CounterMethod[]) {
        counts[key] = 0;
      }
    },
    restore: () => {
      for (const entry of originals) {
        entry.proto[entry.name] = entry.fn;
      }
    },
  };
}

describe("HubDO aggregated RPC methods", () => {
  it("getBotAndSession resolves matching bot/session and preserves miss codes", async () => {
    const stub = hubStub("rpc-consolidation-bot-session");
    const botA = await stub.createBot({ name: "Bot A" });
    const botB = await stub.createBot({ name: "Bot B" });
    const sessionA = await stub.createSession({ botId: botA.id, title: "A chat" });
    const sessionB = await stub.createSession({ botId: botB.id, title: "B chat" });

    const ok = await stub.getBotAndSession(botA.id, sessionA.id);
    expect(ok).toEqual({
      ok: true,
      bot: expect.objectContaining({ id: botA.id, name: "Bot A" }),
      session: expect.objectContaining({ id: sessionA.id, botId: botA.id, title: "A chat" }),
    });

    const missingBot = await stub.getBotAndSession("bot_does_not_exist", sessionA.id);
    expect(missingBot).toEqual({
      ok: false,
      code: "bot_not_found",
      error: "bot bot_does_not_exist does not exist",
    });

    const missingSession = await stub.getBotAndSession(botA.id, "ses_does_not_exist");
    expect(missingSession).toEqual({
      ok: false,
      code: "session_not_found",
      error: "session ses_does_not_exist does not exist for this bot",
    });

    const crossBot = await stub.getBotAndSession(botA.id, sessionB.id);
    expect(crossBot).toEqual({
      ok: false,
      code: "session_not_found",
      error: `session ${sessionB.id} does not exist for this bot`,
    });
  });

  it("getSessionPending returns seeded approvals and secret requests for the target session only", async () => {
    const stub = hubStub("rpc-consolidation-pending");
    const bot = await stub.createBot({ name: "Pending Bot" });
    const session1 = await stub.createSession({ botId: bot.id, title: "Session 1" });
    const session2 = await stub.createSession({ botId: bot.id, title: "Session 2" });

    const apr1 = await stub.createApproval({
      runId: "run_1",
      botId: bot.id,
      machineId: "mac_1",
      toolName: "ask_owner_first",
      argsSummary: "Send email",
      kind: "step",
      stepKind: "send",
      sessionId: session1.id,
      callId: "call_apr_1",
    });
    await stub.createApproval({
      runId: "run_2",
      botId: bot.id,
      machineId: "mac_1",
      toolName: "ask_owner_first",
      argsSummary: "Other session approval",
      kind: "step",
      stepKind: "send",
      sessionId: session2.id,
      callId: "call_apr_2",
    });

    const sr1 = await stub.createSecretRequest({
      botId: bot.id,
      sessionId: session1.id,
      runId: "run_1",
      callId: "call_sr_1",
      routine: false,
      purpose: "Connect GitHub",
      target: { kind: "template", id: "github" },
    });
    expect(sr1.ok).toBe(true);
    const sr2 = await stub.createSecretRequest({
      botId: bot.id,
      sessionId: session2.id,
      runId: "run_2",
      callId: "call_sr_2",
      routine: false,
      purpose: "Connect Linear",
      target: { kind: "template", id: "linear" },
    });
    expect(sr2.ok).toBe(true);

    const pending = await stub.getSessionPending(session1.id);
    expect(pending.partial).toBe(false);
    expect(pending.approvals.map((a) => a.id)).toEqual([apr1.id]);
    expect(pending.secretRequests.map((r) => r.id)).toEqual([sr1.ok ? sr1.request.id : ""]);

    // Existing individual Hub RPC methods remain available and match.
    const oldBot = await stub.getBot(bot.id);
    const oldSession = await stub.getSession(session1.id);
    const oldApprovals = await stub.listApprovals({ sessionId: session1.id });
    const oldSecrets = await stub.listSecretRequests({ sessionId: session1.id });
    expect(oldBot?.id).toBe(bot.id);
    expect(oldSession?.id).toBe(session1.id);
    expect(oldApprovals.map((a) => a.id)).toEqual([apr1.id]);
    expect(oldSecrets.map((r) => r.id)).toEqual([sr1.ok ? sr1.request.id : ""]);
  });

  it("getSessionPending isolates single-side read failures and marks partial: true", async () => {
    const stub = hubStub("rpc-consolidation-partial");
    const bot = await stub.createBot({ name: "Partial Bot" });
    const session = await stub.createSession({ botId: bot.id, title: "Partial Session" });

    const apr = await stub.createApproval({
      runId: "run_p",
      botId: bot.id,
      machineId: "mac_p",
      toolName: "ask_owner_first",
      argsSummary: "Pay invoice",
      kind: "step",
      stepKind: "pay",
      sessionId: session.id,
      callId: "call_p_apr",
    });
    const sr = await stub.createSecretRequest({
      botId: bot.id,
      sessionId: session.id,
      runId: "run_p",
      callId: "call_p_sr",
      routine: false,
      purpose: "Connect GitHub",
      target: { kind: "template", id: "github" },
    });
    expect(sr.ok).toBe(true);
    const secretRequestId = sr.ok ? sr.request.id : "";

    // Fail approvals side only
    await runInDurableObject(stub, async (hub) => {
      const store = (hub as unknown as { store: { listApprovals: (...args: unknown[]) => unknown } })
        .store;
      const origListApprovals = store.listApprovals;
      store.listApprovals = () => {
        throw new Error("simulated approvals read failure");
      };
      try {
        const res = await hub.getSessionPending(session.id);
        expect(res.partial).toBe(true);
        expect(res.approvals).toEqual([]);
        expect(res.secretRequests.map((r) => r.id)).toEqual([secretRequestId]);
      } finally {
        store.listApprovals = origListApprovals;
      }
    });

    // Fail secretRequests side only
    await runInDurableObject(stub, async (hub) => {
      const secrets = (
        hub as unknown as { secrets: { listRequests: (...args: unknown[]) => unknown } }
      ).secrets;
      const origListRequests = secrets.listRequests;
      secrets.listRequests = () => {
        throw new Error("simulated secret requests read failure");
      };
      try {
        const res = await hub.getSessionPending(session.id);
        expect(res.partial).toBe(true);
        expect(res.approvals.map((a) => a.id)).toEqual([apr.id]);
        expect(res.secretRequests).toEqual([]);
      } finally {
        secrets.listRequests = origListRequests;
      }
    });
  });
});

describe("Worker session routes & BotDO.getHistory RPC consolidation", () => {
  beforeEach(async () => {
    await resetMainHub();
  });

  it("BotDO.getHistory omits pendingPartial normally, tolerates RPC failure, and propagates partial", async () => {
    const { testEnv, cookie } = await signIn("rpc-history-tolerance");
    const { botId, sessionId } = await createBotAndSessionViaApi(
      testEnv,
      cookie,
      "History Tolerance Bot",
      "Main Chat",
    );

    const hub = env.HUB.get(env.HUB.idFromName(HUB_INSTANCE_NAME));
    const apr = await hub.createApproval({
      runId: "run_hist",
      botId,
      machineId: "mac_hist",
      toolName: "ask_owner_first",
      argsSummary: "Send message",
      kind: "step",
      stepKind: "send",
      sessionId,
      callId: "call_hist_apr",
    });
    const sr = await hub.createSecretRequest({
      botId,
      sessionId,
      runId: "run_hist",
      callId: "call_hist_sr",
      routine: false,
      purpose: "Connect GitHub",
      target: { kind: "template", id: "github" },
    });
    expect(sr.ok).toBe(true);
    const secretRequestId = sr.ok ? sr.request.id : "";

    // 1. Normal path: approvals & secretRequests present, pendingPartial omitted.
    const normalResp = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botId}/sessions/${sessionId}/messages`, { cookie }),
    );
    expect(normalResp.status).toBe(200);
    const normalHistory = (await normalResp.json()) as ApiHistory;
    expect(normalHistory.approvals?.map((a) => a.id)).toEqual([apr.id]);
    expect(normalHistory.secretRequests?.map((r) => r.id)).toEqual([secretRequestId]);
    expect("pendingPartial" in normalHistory).toBe(false);
    expect(normalHistory.pendingPartial).toBeUndefined();

    // 2. Full RPC rejection: still returns 200 with empty pending lists and pendingPartial: true.
    const origGetSessionPending = HubDO.prototype.getSessionPending;
    HubDO.prototype.getSessionPending = async function () {
      throw new Error("simulated hub rpc failure");
    };
    try {
      const failedResp = await callWorker(
        testEnv,
        makeRequest(`/api/bots/${botId}/sessions/${sessionId}/messages`, { cookie }),
      );
      expect(failedResp.status).toBe(200);
      const failedHistory = (await failedResp.json()) as ApiHistory;
      expect(failedHistory.session.id).toBe(sessionId);
      expect(failedHistory.messages).toEqual([]);
      expect(failedHistory.activeRun).toBeNull();
      expect(failedHistory.approvals).toEqual([]);
      expect(failedHistory.secretRequests).toEqual([]);
      expect(failedHistory.pendingPartial).toBe(true);
    } finally {
      HubDO.prototype.getSessionPending = origGetSessionPending;
    }

    // 3. One-side partial from Hub propagates pendingPartial: true while keeping the other side.
    HubDO.prototype.getSessionPending = async function (sid: string) {
      const full = await origGetSessionPending.call(this, sid);
      return { approvals: [], secretRequests: full.secretRequests, partial: true };
    };
    try {
      const partialResp = await callWorker(
        testEnv,
        makeRequest(`/api/bots/${botId}/sessions/${sessionId}/messages`, { cookie }),
      );
      expect(partialResp.status).toBe(200);
      const partialHistory = (await partialResp.json()) as ApiHistory;
      expect(partialHistory.approvals).toEqual([]);
      expect(partialHistory.secretRequests?.map((r) => r.id)).toEqual([secretRequestId]);
      expect(partialHistory.pendingPartial).toBe(true);
    } finally {
      HubDO.prototype.getSessionPending = origGetSessionPending;
    }
  });

  it("enforces exact DO RPC counts on GET messages and POST presence through worker.fetch", async () => {
    const { testEnv, cookie } = await signIn("rpc-call-counts");
    const { botId, sessionId } = await createBotAndSessionViaApi(
      testEnv,
      cookie,
      "Count Bot",
      "Count Session",
    );

    // Let one-time BotDO startup waitUntil tasks (e.g. initial work-dispatch/dream sync)
    // finish before counting steady-state per-request RPCs.
    const warmup = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botId}/sessions/${sessionId}/messages`, { cookie }),
    );
    expect(warmup.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const probe = instrumentRpcMethods();
    try {
      // GET /api/bots/:botId/sessions/:sessionId/messages
      probe.reset();
      const messagesResp = await callWorker(
        testEnv,
        makeRequest(`/api/bots/${botId}/sessions/${sessionId}/messages`, { cookie }),
      );
      expect(messagesResp.status).toBe(200);
      expect(probe.counts).toEqual({
        getDeviceByTokenHash: 1,
        getBot: 0,
        getSession: 0,
        getBotAndSession: 1,
        listApprovals: 0,
        listSecretRequests: 0,
        getSessionPending: 1,
        getHistory: 1,
        setSessionPresence: 0,
      });
      expect(probe.total()).toBe(4);

      // POST /api/bots/:botId/sessions/:sessionId/presence
      probe.reset();
      const presenceResp = await callWorker(
        testEnv,
        makeRequest(`/api/bots/${botId}/sessions/${sessionId}/presence`, {
          method: "POST",
          cookie,
          body: { viewing: true },
        }),
      );
      expect(presenceResp.status).toBe(200);
      expect(probe.counts).toEqual({
        getDeviceByTokenHash: 1,
        getBot: 0,
        getSession: 0,
        getBotAndSession: 1,
        listApprovals: 0,
        listSecretRequests: 0,
        getSessionPending: 0,
        getHistory: 0,
        setSessionPresence: 1,
      });
      expect(probe.total()).toBe(3);
    } finally {
      probe.restore();
    }
  });

  it("preserves HTTP status and error codes across unauthenticated, missing, and cross-bot session routes", async () => {
    const { testEnv, cookie } = await signIn("rpc-error-contract");
    const botA = await createBotAndSessionViaApi(testEnv, cookie, "Err Bot A", "Chat A");
    const botB = await createBotAndSessionViaApi(testEnv, cookie, "Err Bot B", "Chat B");

    // Unauthenticated request stays 401
    const unauth = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/${botA.sessionId}/messages`),
    );
    expect(unauth.status).toBe(401);

    // GET .../messages error codes
    const msgMissingBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/bot_missing/sessions/${botA.sessionId}/messages`, { cookie }),
    );
    expect(msgMissingBot.status).toBe(404);
    expect(((await msgMissingBot.json()) as { error: { code: string } }).error.code).toBe(
      "bot_not_found",
    );

    const msgMissingSession = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/ses_missing/messages`, { cookie }),
    );
    expect(msgMissingSession.status).toBe(404);
    expect(((await msgMissingSession.json()) as { error: { code: string } }).error.code).toBe(
      "session_not_found",
    );

    const msgCrossBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/${botB.sessionId}/messages`, { cookie }),
    );
    expect(msgCrossBot.status).toBe(404);
    expect(((await msgCrossBot.json()) as { error: { code: string } }).error.code).toBe(
      "session_not_found",
    );

    // POST .../presence error codes
    const presenceMissingBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/bot_missing/sessions/${botA.sessionId}/presence`, {
        method: "POST",
        cookie,
        body: { viewing: true },
      }),
    );
    expect(presenceMissingBot.status).toBe(404);
    expect(((await presenceMissingBot.json()) as { error: { code: string } }).error.code).toBe(
      "bot_not_found",
    );

    const presenceCrossBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/${botB.sessionId}/presence`, {
        method: "POST",
        cookie,
        body: { viewing: true },
      }),
    );
    expect(presenceCrossBot.status).toBe(404);
    expect(((await presenceCrossBot.json()) as { error: { code: string } }).error.code).toBe(
      "session_not_found",
    );

    // PATCH /api/bots/:botId/sessions/:sessionId error codes + happy path
    const patchMissingBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/bot_missing/sessions/${botA.sessionId}`, {
        method: "PATCH",
        cookie,
        body: { title: "Renamed" },
      }),
    );
    expect(patchMissingBot.status).toBe(404);
    expect(((await patchMissingBot.json()) as { error: { code: string } }).error.code).toBe(
      "bot_not_found",
    );

    const patchMissingSession = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/ses_missing`, {
        method: "PATCH",
        cookie,
        body: { title: "Renamed" },
      }),
    );
    expect(patchMissingSession.status).toBe(404);
    expect(((await patchMissingSession.json()) as { error: { code: string } }).error.code).toBe(
      "session_not_found",
    );

    const patchCrossBot = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/${botB.sessionId}`, {
        method: "PATCH",
        cookie,
        body: { title: "Renamed" },
      }),
    );
    expect(patchCrossBot.status).toBe(404);
    expect(((await patchCrossBot.json()) as { error: { code: string } }).error.code).toBe(
      "session_not_found",
    );

    const patchOk = await callWorker(
      testEnv,
      makeRequest(`/api/bots/${botA.botId}/sessions/${botA.sessionId}`, {
        method: "PATCH",
        cookie,
        body: { title: "Renamed A" },
      }),
    );
    expect(patchOk.status).toBe(200);
    expect(((await patchOk.json()) as { session: { title: string } }).session.title).toBe(
      "Renamed A",
    );
  });
});
