import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import type { ApiSession } from "@tinybots/protocol";
import { handleApi } from "../src/api/index";
import type { BotDO } from "../src/bot-do";
import type { HubDO } from "../src/hub-do";
import { hubStub } from "./helpers";

const DAY = 24 * 60 * 60 * 1000;
const SETTINGS = "/api/settings/archive-retention";
const botStub = (botId: string) =>
  env.BOT.get(env.BOT.idFromName(botId)) as unknown as Pick<BotDO, "sendMessage"> & BotDO;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  return handleApi(request, env, createExecutionContext(), { deviceId: "dev_test" });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function createBot(name: string, connection = false): Promise<string> {
  const created = await api("/api/bots", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  expect(created.status).toBe(201);
  const body = await json<{ bot: { id: string } }>(created);
  if (!connection) return body.bot.id;
  const configured = await api("/api/model/connections/ai_gateway", {
    method: "PUT",
    body: JSON.stringify({ gatewayId: "gateway-test", modelId: "fake-model" }),
  });
  expect(configured.status).toBe(200);
  const patched = await api(`/api/bots/${body.bot.id}`, {
    method: "PATCH",
    body: JSON.stringify({ modelConnectionId: "ai_gateway", modelId: "fake-model" }),
  });
  expect(patched.status).toBe(200);
  return body.bot.id;
}

async function createChat(botId: string, title: string) {
  const list = `/api/bots/${botId}/sessions`;
  const response = await api(list, { method: "POST", body: JSON.stringify({ title }) });
  expect(response.status).toBe(201);
  const { session } = await json<{ session: ApiSession }>(response);
  expect(session.archivedAt).toBeNull();
  return { id: session.id, list, path: `${list}/${session.id}` };
}

async function changeArchive(path: string, action: "archive" | "unarchive" = "archive") {
  const response = await api(`${path}/${action}`, { method: "POST" });
  expect(response.status).toBe(200);
  return (await json<{ session: ApiSession }>(response)).session;
}

async function sessions(path: string) {
  const response = await api(path);
  expect(response.status).toBe(200);
  return (await json<{ sessions: ApiSession[] }>(response)).sessions;
}

async function settings(method = "GET", body?: unknown) {
  const response = await api(SETTINGS, { method, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return response.json();
}

async function clock(now: number | null, alarm = false) {
  return runInDurableObject(hubStub("hub") as never, async (hub: HubDO, state) => {
    hub.setTestNow(now);
    if (alarm) await hub.alarm();
    return state.storage.getAlarm();
  });
}

async function botRows(botId: string, sessionId: string) {
  return runInDurableObject(botStub(botId) as never, (_bot: unknown, state: DurableObjectState) => {
    const sql = state.storage.sql;
    return {
      sessions: sql.exec("SELECT * FROM bot_sessions WHERE hub_id = ?", sessionId).toArray().length,
      messages: sql.exec("SELECT * FROM bot_messages WHERE session_id = ?", sessionId).toArray().length,
    };
  });
}

afterEach(async () => {
  await runInDurableObject(hubStub("hub") as never, async (hub: HubDO, state) => {
    hub.setTestNow(null);
    await state.storage.delete("hub_archive_sweep_last_at");
  });
  await settings("PUT", { retentionDays: 60 });
});

describe("archive retention", () => {
  it("persists custom and unlimited settings and rejects invalid updates", async () => {
    expect(await settings()).toEqual({ settings: { retentionDays: 60 } });
    for (const retentionDays of [1, 3650, 7]) {
      const expected = { settings: { retentionDays } };
      expect(await settings("PATCH", { retentionDays })).toEqual(expected);
      expect(await settings()).toEqual(expected);
    }
    const invalid = [0, -1, 1.5, "10", true, 3651].map((retentionDays) => ({ retentionDays }));
    for (const body of [null, {}, [], ...invalid]) {
      const response = await api(SETTINGS, { method: "PUT", body: JSON.stringify(body) });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_setting" } });
    }
    expect(await settings()).toEqual({ settings: { retentionDays: 7 } });
    await settings("PUT", { retentionDays: null });
    expect(await settings()).toEqual({ settings: { retentionDays: null } });
    expect((await api(SETTINGS, { method: "DELETE" })).status).toBe(405);
  });

  it("hides archived chats, blocks actions, and starts a new clock only after restore", async () => {
    const botId = await createBot("archive-list");
    const { id, path, list } = await createChat(botId, "Old");
    const other = await createChat(botId, "Current");
    const now = Date.now();
    await clock(now);
    const archived = await changeArchive(path);
    expect(archived.archivedAt).toBe(now);
    // Archiving again does not reset the clock.
    await clock(now + DAY);
    expect(await changeArchive(path)).toEqual(archived);
    expect(await sessions(list)).toEqual([expect.objectContaining({ id: other.id, archivedAt: null })]);
    expect(await sessions(list + "?archived=1")).toEqual([archived]);
    expect((await sessions(list + "?includeArchived=1")).map((s) => s.id)).toEqual([other.id, id]);
    for (const method of ["GET", "POST"]) {
      const response = await api(path + "/messages", {
        method,
        ...(method === "POST" ? { body: JSON.stringify({ text: "Blocked" }) } : {}),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "session_archived" } });
    }
    expect(await (await api(`/api/bots/${botId}`)).json()).toMatchObject({ bot: { activeRuns: [] } });
    expect((await api(path + "/archive")).status).toBe(405);
    const direct = await botStub(botId).sendMessage({
      botId,
      sessionId: id,
      sessionTitle: archived.title,
      text: "Direct",
    });
    expect(direct).toMatchObject({
      accepted: false,
      blocked: { message: "This chat is archived. Restore it first." },
      draft: "Direct",
    });
    await clock(now + 2 * DAY);
    expect((await changeArchive(path, "unarchive")).archivedAt).toBeNull();
    expect(await sessions(list)).toHaveLength(2);
    expect((await api(path + "/messages")).status).toBe(200);
    // Re-archiving after restore resets the retention timestamp.
    const rearchived = await changeArchive(path);
    expect(rearchived.archivedAt).toBe(now + 2 * DAY);
    await changeArchive(path, "unarchive");
  });

  it("rejects archiving a work thread", async () => {
    const botId = await createBot("archive-work");
    const work = await hubStub("hub").createSession({ botId, kind: "work", title: "Work" });
    const response = await api(`/api/bots/${botId}/sessions/${work.id}/archive`, { method: "POST" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_session_kind" } });
  });

  it("stops an active run and keeps its data until permanent deletion", async () => {
    const botId = await createBot("archive-active", true);
    const { path, id, list } = await createChat(botId, "Active");
    await runInDurableObject(botStub(botId) as never, async (bot: BotDO) => {
      await bot.configureTestModel({
        holdTool: true,
        turns: [
          { kind: "toolCall", name: "current_time", args: {}, id: "call_archive_active" },
          { kind: "text", text: "Done." },
        ],
      });
    });
    expect(
      (await api(`${path}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "Stay active" }),
      })).status,
    ).toBe(202);
    await waitUntil(async () => {
      const bot = await json<{ bot: { activeRuns: unknown[] } }>(await api(`/api/bots/${botId}`));
      return bot.bot.activeRuns.length > 0;
    });
    const archived = await changeArchive(path);
    expect(archived.archivedAt).toEqual(expect.any(Number));
    expect(await hubStub("hub").getSession(id)).toMatchObject({ archivedAt: archived.archivedAt });
    expect(await (await api(`/api/bots/${botId}`)).json()).toMatchObject({ bot: { activeRuns: [] } });
    expect((await botRows(botId, id)).messages).toBeGreaterThan(0);
    expect((await api(path, { method: "DELETE" })).status).toBe(200);
    expect(await hubStub("hub").getSession(id)).toBeNull();
    expect(await sessions(list + "?archived=1")).toEqual([]);
    expect(await botRows(botId, id)).toEqual({ sessions: 0, messages: 0 });
    expect(await hubStub("hub").listArchivedSessions(botId)).toEqual([]);
  });

  it("sweeps at the default 60 days and not before", async () => {
    const botId = await createBot("archive-default-sweep", true);
    const chat = await createChat(botId, "Default");
    const now = Date.now();
    await clock(now);
    await changeArchive(chat.path);
    // First sweep just before expiry records the daily cleanup slot.
    await clock(now + 60 * DAY - 1, true);
    expect(await hubStub("hub").getSession(chat.id)).toBeTruthy();
    // The next daily slot is 24h after the first sweep; the expired chat is deleted.
    await clock(now + 60 * DAY - 1 + DAY, true);
    expect(await hubStub("hub").getSession(chat.id)).toBeNull();
    expect(await botRows(botId, chat.id)).toEqual({ sessions: 0, messages: 0 });
  });

  it("sweeps custom deadlines, respects the daily throttle, and skips never", async () => {
    const botId = await createBot("archive-sweep", true);
    const old = await createChat(botId, "Expired");
    const recent = await createChat(botId, "Recent");
    await runInDurableObject(botStub(botId) as never, async (bot: BotDO) => {
      await bot.configureTestModel({
        turns: [{ kind: "text", text: "Saved." }],
      });
    });
    const sent = await api(old.path + "/messages", {
      method: "POST",
      body: JSON.stringify({ text: "Remember this" }),
    });
    expect(sent.status).toBe(202);
    await waitUntil(async () => (await botRows(botId, old.id)).messages >= 2);
    const now = Date.now();
    await clock(now);
    await changeArchive(old.path);
    await settings("PUT", { retentionDays: 7 });
    await clock(now + 2 * DAY);
    await changeArchive(recent.path);
    // First sweep before expiry records the daily slot; nothing is deleted.
    await clock(now + 6 * DAY + 1, true);
    expect(await hubStub("hub").getSession(old.id)).toBeTruthy();
    // Less than 24h later is throttled even though old is past 7 days.
    await clock(now + 7 * DAY, true);
    expect(await hubStub("hub").getSession(old.id)).toBeTruthy();
    // Exactly 24h after the first sweep deletes only the expired chat.
    await clock(now + 7 * DAY + 1, true);
    expect(await hubStub("hub").getSession(old.id)).toBeNull();
    expect(await botRows(botId, old.id)).toEqual({ sessions: 0, messages: 0 });
    expect(await hubStub("hub").getSession(recent.id)).toMatchObject({ archivedAt: now + 2 * DAY });
    expect((await botRows(botId, recent.id)).sessions).toBe(1);
    // Never auto-deletes, even far in the future.
    await settings("PATCH", { retentionDays: null });
    await clock(now + 4000 * DAY, true);
    expect(await hubStub("hub").getSession(recent.id)).toBeTruthy();
    expect((await botRows(botId, recent.id)).sessions).toBe(1);
    await changeArchive(recent.path, "unarchive");
  });

  it("guards archiving chats with active bound origin-chat tasks and deletes only active tasks on confirm", async () => {
    const botId = await createBot("archive-bound-tasks", true);
    const chat = await createChat(botId, "Ops chat");
    const now = Date.parse("2026-12-18T07:00:00Z");
    await clock(now);

    // Create two active origin-chat tasks, one paused origin-chat task, and one done one-time task.
    const active1 = await hubStub("hub").createRoutine({
      botId,
      name: "Hourly health check",
      prompt: "Check health.",
      schedule: { kind: "every", minutes: 60 },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
    });
    const active2 = await hubStub("hub").createRoutine({
      botId,
      name: "Evening digest",
      prompt: "Summarize day.",
      schedule: { kind: "daily", time: "18:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
    });
    const paused = await hubStub("hub").createRoutine({
      botId,
      name: "Paused audit",
      prompt: "Audit later.",
      schedule: { kind: "daily", time: "12:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
      enabled: false,
    });
    const doneOnce = await hubStub("hub").createRoutine({
      botId,
      name: "Finished one-off",
      prompt: "Already ran.",
      schedule: { kind: "once", at: now + 60_000 },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
      nextRunAt: null,
    });

    // Start an active run in the chat to verify unconfirmed archive does NOT stop it.
    await runInDurableObject(botStub(botId) as never, async (bot: BotDO) => {
      await bot.configureTestModel({
        holdTool: true,
        turns: [
          { kind: "toolCall", name: "current_time", args: {}, id: "call_guard_run" },
          { kind: "text", text: "Still running." },
        ],
      });
    });
    expect(
      (
        await api(`${chat.path}/messages`, {
          method: "POST",
          body: JSON.stringify({ text: "Stay busy" }),
        })
      ).status,
    ).toBe(202);
    await waitUntil(async () => {
      const bot = await json<{ bot: { activeRuns: unknown[] } }>(await api(`/api/bots/${botId}`));
      return bot.bot.activeRuns.length > 0;
    });

    // Empty body archive returns 409 scheduled_tasks_bound naming/counting active tasks without stopping or archiving.
    const unconfirmed = await api(`${chat.path}/archive`, { method: "POST" });
    expect(unconfirmed.status).toBe(409);
    const errBody = await json<{ error: { code: string; message: string } }>(unconfirmed);
    expect(errBody.error.code).toBe("scheduled_tasks_bound");
    expect(errBody.error.message).toContain("2 active scheduled tasks");
    expect(errBody.error.message).toContain("Hourly health check");
    expect(errBody.error.message).toContain("Evening digest");
    expect(errBody.error.message).not.toContain("Paused audit");

    // Chat is STILL active and its run was NOT stopped.
    expect((await hubStub("hub").getSession(chat.id))?.archivedAt).toBeNull();
    expect(
      (await json<{ bot: { activeRuns: unknown[] } }>(await api(`/api/bots/${botId}`))).bot.activeRuns
        .length,
    ).toBeGreaterThan(0);

    // Invalid confirmedRoutineIds is rejected with 400 invalid_setting.
    const badIds = await api(`${chat.path}/archive`, {
      method: "POST",
      body: JSON.stringify({ confirmDeleteScheduledTasks: true, confirmedRoutineIds: "not-an-array" }),
    });
    expect(badIds.status).toBe(400);
    expect(await badIds.json()).toMatchObject({ error: { code: "invalid_setting" } });

    // Confirm flag without confirmedRoutineIds is still rejected with 409 and does not archive/delete.
    const missingIds = await api(`${chat.path}/archive`, {
      method: "POST",
      body: JSON.stringify({ confirmDeleteScheduledTasks: true }),
    });
    expect(missingIds.status).toBe(409);
    expect(await missingIds.json()).toMatchObject({ error: { code: "scheduled_tasks_bound" } });
    expect((await hubStub("hub").getSession(chat.id))?.archivedAt).toBeNull();
    expect(await hubStub("hub").getRoutine(active1.id)).toBeTruthy();
    expect(await hubStub("hub").getRoutine(active2.id)).toBeTruthy();

    // Direct store archiveSession enforces the guard and exact confirmedRoutineIds itself too.
    await runInDurableObject(hubStub("hub") as never, async (hub: HubDO) => {
      for (const opts of [
        undefined,
        { confirmDeleteScheduledTasks: true },
        { confirmDeleteScheduledTasks: true, confirmedRoutineIds: [active1.id] },
      ]) {
        try {
          await hub.archiveSession(chat.id, opts);
          expect.unreachable("expected scheduled_tasks_bound");
        } catch (error) {
          expect((error as { code?: string }).code).toBe("scheduled_tasks_bound");
          expect((error as Error).message).toMatch(/2 active scheduled tasks/);
        }
      }
    });

    // Explicit confirmation with all active IDs stops the run, archives the chat, deletes ONLY active bound tasks, and keeps paused/done ones.
    const confirmed = await api(`${chat.path}/archive`, {
      method: "POST",
      body: JSON.stringify({
        confirmDeleteScheduledTasks: true,
        confirmedRoutineIds: [active1.id, active2.id],
      }),
    });
    expect(confirmed.status).toBe(200);
    const confirmedBody = await json<{ session: ApiSession; deletedRoutineIds?: string[] }>(confirmed);
    expect(confirmedBody.session.archivedAt).toEqual(expect.any(Number));
    expect(confirmedBody.deletedRoutineIds).toEqual([active1.id, active2.id]);

    expect(await hubStub("hub").getRoutine(active1.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(active2.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(paused.id)).toBeTruthy();
    expect(await hubStub("hub").getRoutine(doneOnce.id)).toBeTruthy();

    // routine.changed deleted events were emitted for each deleted routine.
    const events = await runInDurableObject(botStub(botId) as never, (bot: BotDO) =>
      bot.listEvents(botId, 0),
    );
    expect(
      events.some((e) => e.type === "routine.changed" && e.action === "deleted" && e.routineId === active1.id),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "routine.changed" && e.action === "deleted" && e.routineId === active2.id),
    ).toBe(true);

    // Permanent deleteSession cleans up remaining paused/done bound routines so no orphans remain.
    expect((await api(chat.path, { method: "DELETE" })).status).toBe(200);
    expect(await hubStub("hub").getRoutine(paused.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(doneOnce.id)).toBeNull();
  });

  it("allows archiving without confirmation when only paused bound tasks exist and cleans them up on expired-archive sweep", async () => {
    const botId = await createBot("archive-paused-sweep", true);
    const chat = await createChat(botId, "Paused only");
    const now = Date.parse("2026-12-18T07:00:00Z");
    await clock(now);

    const paused = await hubStub("hub").createRoutine({
      botId,
      name: "Paused reminder",
      prompt: "Paused.",
      schedule: { kind: "daily", time: "09:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
      enabled: false,
    });

    // Archives cleanly with empty body (no confirmation needed) and keeps paused routine.
    const archived = await changeArchive(chat.path);
    expect(archived.archivedAt).toBe(now);
    expect(await hubStub("hub").getRoutine(paused.id)).toBeTruthy();

    // Expired-archive sweep permanently deletes the session and cleans up the bound paused routine.
    await settings("PUT", { retentionDays: 7 });
    await clock(now + 7 * DAY + 1, true);
    expect(await hubStub("hub").getSession(chat.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(paused.id)).toBeNull();
  });

  it("refuses stale archive confirmation when another active bound task is added, and deletes only active tasks when confirmed IDs are a superset", async () => {
    const botId = await createBot("archive-race-confirm", true);
    const chat = await createChat(botId, "Race chat");
    const now = Date.parse("2026-12-18T07:00:00Z");
    await clock(now);

    const active1 = await hubStub("hub").createRoutine({
      botId,
      name: "First alert",
      prompt: "Check 1.",
      schedule: { kind: "daily", time: "09:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
    });
    const active2 = await hubStub("hub").createRoutine({
      botId,
      name: "Second alert",
      prompt: "Check 2.",
      schedule: { kind: "daily", time: "10:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
    });

    // Client opened dialog seeing [active1, active2], then active3 is created before confirm.
    const active3 = await hubStub("hub").createRoutine({
      botId,
      name: "Third late alert",
      prompt: "Check 3.",
      schedule: { kind: "daily", time: "11:00" },
      timezone: "UTC",
      runIn: "origin-chat",
      sessionId: chat.id,
    });

    const stale = await api(`${chat.path}/archive`, {
      method: "POST",
      body: JSON.stringify({
        confirmDeleteScheduledTasks: true,
        confirmedRoutineIds: [active1.id, active2.id],
      }),
    });
    expect(stale.status).toBe(409);
    const staleBody = await json<{ error: { code: string; message: string } }>(stale);
    expect(staleBody.error.code).toBe("scheduled_tasks_bound");
    expect(staleBody.error.message).toContain("3 active scheduled tasks");
    expect(staleBody.error.message).toContain("Third late alert");

    // Nothing was archived or deleted.
    expect((await hubStub("hub").getSession(chat.id))?.archivedAt).toBeNull();
    expect(await hubStub("hub").getRoutine(active1.id)).toBeTruthy();
    expect(await hubStub("hub").getRoutine(active2.id)).toBeTruthy();
    expect(await hubStub("hub").getRoutine(active3.id)).toBeTruthy();

    // Confirming with all 3 active IDs (plus an already-gone extra ID) succeeds and deletes all 3.
    const ok = await api(`${chat.path}/archive`, {
      method: "POST",
      body: JSON.stringify({
        confirmDeleteScheduledTasks: true,
        confirmedRoutineIds: [active1.id, active2.id, active3.id, "rt_already_gone"],
      }),
    });
    expect(ok.status).toBe(200);
    const okBody = await json<{ session: ApiSession; deletedRoutineIds?: string[] }>(ok);
    expect(okBody.session.archivedAt).toEqual(expect.any(Number));
    expect(okBody.deletedRoutineIds).toEqual([active1.id, active2.id, active3.id]);
    expect(await hubStub("hub").getRoutine(active1.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(active2.id)).toBeNull();
    expect(await hubStub("hub").getRoutine(active3.id)).toBeNull();
  });
});
