import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi } from "../src/api/index";
import { hubStub } from "./helpers";

interface AgentSnapshot {
  callId: string;
  sessionId: string;
  runId: string | null;
  machineId: string;
  updatedAt: number;
  events: Array<{ seq: number; ts: number; event: { kind: string; text?: string; state?: string } }>;
  truncated?: true;
}

interface ActivityRpc {
  listEvents(botId: string, after?: number): Promise<unknown[]>;
  listAgentActivity(
    botId: string,
    options?: {
      full?: boolean;
      updatedSince?: number;
      maxCalls?: number;
      maxEventsPerCall?: number;
      maxBytesPerCall?: number;
    },
  ): Promise<AgentSnapshot[]>;
}

function rawBot(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

function activityRpc(botId: string): ActivityRpc {
  return rawBot(botId) as unknown as ActivityRpc;
}

const encoder = new TextEncoder();
function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

let counter = 0;

async function seedActivityBot(name: string): Promise<{ botId: string; sessionId: string }> {
  const suffix = `${++counter}_${crypto.randomUUID().slice(0, 6)}`;
  const botId = `bot_act_${name}_${suffix}`;
  const sessionId = `sess_act_${name}_${suffix}`;
  await hubStub("hub").createBot({ id: botId, name });
  await hubStub("hub").createSession({ id: sessionId, botId, title: `${name} chat` });
  await activityRpc(botId).listEvents(botId, 0);
  return { botId, sessionId };
}

interface EventSpec {
  kind: string;
  [key: string]: unknown;
}

interface CallSpec {
  callId: string;
  runId: string;
  finished: boolean;
  /** `created_at` of the first event; each following event is one ms later. */
  base: number;
  events: EventSpec[];
}

async function seedCalls(botId: string, sessionId: string, calls: CallSpec[]): Promise<void> {
  await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO bot_sessions (hub_id, pi_id, title, created_at, last_used_at) VALUES (?, ?, 'Chat', 1, 1)",
      sessionId,
      `pi_${sessionId}`,
    );
    for (const call of calls) {
      state.storage.sql.exec(
        `INSERT OR IGNORE INTO bot_runs
           (id, bot_id, session_id, session_title, operation_id, status, paused, started_at, updated_at,
            usage_before_json, usage_per_conversation, connection_id, connection_kind, model_id, timezone, origin, finished_at)
         VALUES (?, ?, ?, 'Chat', ?, ?, 0, ?, ?, '{}', 0, 'conn', 'gateway', 'model', 'UTC', 'chat', ?)`,
        call.runId,
        botId,
        sessionId,
        `op_${call.runId}`,
        call.finished ? "done" : "running",
        call.base,
        call.base,
        call.finished ? call.base + call.events.length : null,
      );
      call.events.forEach((event, index) => {
        state.storage.sql.exec(
          `INSERT OR REPLACE INTO bot_agent_activity
             (call_id, seq, ts, event_json, run_id, session_id, machine_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'machine_act', ?)`,
          call.callId,
          index + 1,
          call.base + index,
          JSON.stringify(event),
          call.runId,
          sessionId,
          call.base + index,
        );
      });
    }
  });
}

const STARTED: EventSpec = {
  kind: "started",
  runtime: "acp",
  agent: "antigravity",
  can_steer: false,
  can_permission: true,
};
const RUNNING: EventSpec = { kind: "status", state: "running" };
const COMPLETED: EventSpec = { kind: "status", state: "completed" };

function delta(text: string): EventSpec {
  return { kind: "message_delta", block_id: "block_1", text };
}

describe("P1-3 bounded agent activity replay", () => {
  it("returns only active calls by default, adds calls updated after updatedSince, and keeps full as the explicit legacy entry", async () => {
    const { botId, sessionId } = await seedActivityBot("filter");
    await seedCalls(botId, sessionId, [
      {
        callId: "call_active",
        runId: "run_active",
        finished: false,
        base: 20_000,
        events: [STARTED, RUNNING],
      },
      {
        callId: "call_old",
        runId: "run_old",
        finished: true,
        base: 100,
        events: [STARTED, ...Array.from({ length: 28 }, () => delta("old output")), COMPLETED],
      },
      {
        callId: "call_recent",
        runId: "run_recent",
        finished: true,
        base: 50_000,
        events: [STARTED, RUNNING, COMPLETED],
      },
    ]);
    const rpc = activityRpc(botId);

    const active = await rpc.listAgentActivity(botId);
    expect(active.map((snapshot) => snapshot.callId)).toEqual(["call_active"]);
    expect(active[0]!.events.map((entry) => entry.event.kind)).toEqual(["started", "status"]);
    expect(active[0]!.truncated).toBeUndefined();
    expect(active[0]!.updatedAt).toBe(20_001);
    expect(active[0]!.sessionId).toBe(sessionId);
    expect(active[0]!.machineId).toBe("machine_act");

    // A finished call is included only when it changed after updatedSince.
    const since = await rpc.listAgentActivity(botId, { updatedSince: 1_000 });
    expect(since.map((snapshot) => snapshot.callId)).toEqual(["call_recent", "call_active"]);
    expect(since[0]!.events.map((entry) => entry.event.kind)).toEqual(["started", "status", "status"]);

    // Explicit full entry: the old unbounded replay for every call.
    const full = await rpc.listAgentActivity(botId, { full: true });
    expect(full.map((snapshot) => snapshot.callId).sort()).toEqual(["call_active", "call_old", "call_recent"]);
    const old = full.find((snapshot) => snapshot.callId === "call_old")!;
    expect(old.events).toHaveLength(30);
    expect(old.truncated).toBeUndefined();

    // maxCalls bounds the default read.
    const one = await rpc.listAgentActivity(botId, { updatedSince: 1_000, maxCalls: 1 });
    expect(one.map((snapshot) => snapshot.callId)).toEqual(["call_recent"]);
  });

  it("caps events and bytes per call, keeps the started head, and records measured reductions", async () => {
    const { botId, sessionId } = await seedActivityBot("caps");
    // Shaped like a busy day's call: ~1000 streamed deltas of 500 characters.
    const bigEvents: EventSpec[] = [STARTED];
    for (let i = 0; i < 1_000; i += 1) bigEvents.push(delta("x".repeat(500)));
    bigEvents.push(COMPLETED);
    const wideEvents: EventSpec[] = [STARTED];
    for (let i = 0; i < 30; i += 1) wideEvents.push(delta("y".repeat(16_000)));
    wideEvents.push(COMPLETED);
    await seedCalls(botId, sessionId, [
      { callId: "call_big", runId: "run_big", finished: false, base: 100_000, events: bigEvents },
      { callId: "call_wide", runId: "run_wide", finished: false, base: 200_000, events: wideEvents },
      {
        callId: "call_small",
        runId: "run_small",
        finished: false,
        base: 300_000,
        events: [STARTED, RUNNING],
      },
    ]);
    const rpc = activityRpc(botId);

    const full = await rpc.listAgentActivity(botId, { full: true });
    const fullBig = full.find((snapshot) => snapshot.callId === "call_big")!;
    const fullWide = full.find((snapshot) => snapshot.callId === "call_wide")!;
    const baselineBigBytes = jsonBytes(fullBig.events);
    const baselineWideBytes = jsonBytes(fullWide.events);
    expect(fullBig.events).toHaveLength(1_002);
    expect(baselineBigBytes).toBeGreaterThan(500_000);
    expect(baselineWideBytes).toBeGreaterThan(480_000);

    const bounded = await rpc.listAgentActivity(botId);
    const big = bounded.find((snapshot) => snapshot.callId === "call_big")!;
    const wide = bounded.find((snapshot) => snapshot.callId === "call_wide")!;
    const small = bounded.find((snapshot) => snapshot.callId === "call_small")!;

    // call_big: event-count cap (200 including the started head).
    expect(big.events.length).toBeLessThanOrEqual(200);
    expect(big.truncated).toBe(true);
    expect(big.events[0]).toMatchObject({ seq: 1, event: { kind: "started", agent: "antigravity" } });
    expect(big.events.at(-1)).toMatchObject({ seq: 1_002, event: { kind: "status", state: "completed" } });
    const bigSeqs = big.events.map((entry) => entry.seq);
    expect(new Set(bigSeqs).size).toBe(bigSeqs.length);
    expect(bigSeqs.every((seq, index) => index === 0 || seq > bigSeqs[index - 1]!)).toBe(true);
    const bigBytes = jsonBytes(big.events);
    expect(bigBytes).toBeLessThanOrEqual(48 * 1024);

    // call_wide: fewer events but each is large, so the byte cap binds first.
    expect(wide.events.length).toBeLessThanOrEqual(200);
    expect(wide.events.length).toBeLessThan(fullWide.events.length);
    expect(wide.truncated).toBe(true);
    expect(wide.events[0]).toMatchObject({ seq: 1, event: { kind: "started" } });
    expect(wide.events.at(-1)).toMatchObject({ seq: 32, event: { kind: "status", state: "completed" } });
    const wideBytes = jsonBytes(wide.events);
    expect(wideBytes).toBeLessThanOrEqual(48 * 1024);

    // A small active call fits: every event, no truncation flag.
    expect(small.events.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(small.truncated).toBeUndefined();

    // Measured on this seeded workload (a unit-test measurement, not production
    // traffic): both caps cut per-call events and bytes by well over half.
    const reduction = (before: number, after: number) => 1 - after / before;
    const measurements = {
      callBigEvents: { before: fullBig.events.length, after: big.events.length, reduction: reduction(fullBig.events.length, big.events.length) },
      callBigBytes: { before: baselineBigBytes, after: bigBytes, reduction: reduction(baselineBigBytes, bigBytes) },
      callWideEvents: { before: fullWide.events.length, after: wide.events.length, reduction: reduction(fullWide.events.length, wide.events.length) },
      callWideBytes: { before: baselineWideBytes, after: wideBytes, reduction: reduction(baselineWideBytes, wideBytes) },
    };
    console.log("P1-3 activity cap measurements", JSON.stringify(measurements));
    for (const item of Object.values(measurements)) {
      expect(item.after).toBeLessThanOrEqual(item.before * 0.5);
      expect(item.reduction).toBeGreaterThanOrEqual(0.5);
    }

    // Explicit overrides are clamped, never unbounded.
    const custom = await rpc.listAgentActivity(botId, { maxEventsPerCall: 5, maxBytesPerCall: 2_000 });
    const customBig = custom.find((snapshot) => snapshot.callId === "call_big")!;
    expect(customBig.events.length).toBeLessThanOrEqual(5);
    expect(jsonBytes(customBig.events)).toBeLessThanOrEqual(2_000);
    expect(customBig.truncated).toBe(true);
    const clamped = await rpc.listAgentActivity(botId, { maxEventsPerCall: 10_000_000 });
    const clampedBig = clamped.find((snapshot) => snapshot.callId === "call_big")!;
    expect(clampedBig.events.length).toBeLessThanOrEqual(500);
  });

  it("serves bounded activity by default over HTTP and keeps full/updatedSince as explicit queries", async () => {
    const api = async (path: string, init: RequestInit = {}) =>
      await handleApi(
        new Request(`https://tinybot.test${path}`, {
          ...init,
          headers: { "content-type": "application/json", ...(init.headers ?? {}) },
        }),
        env,
        createExecutionContext(),
        { deviceId: "dev_test" },
      );
    const createdBot = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "act-route" }) });
    expect(createdBot.status).toBe(201);
    const botId = ((await createdBot.json()) as { bot: { id: string } }).bot.id;
    const createdSession = await api(`/api/bots/${botId}/sessions`, {
      method: "POST",
      body: JSON.stringify({ title: "act chat" }),
    });
    expect(createdSession.status).toBe(201);
    const sessionId = ((await createdSession.json()) as { session: { id: string } }).session.id;
    await activityRpc(botId).listEvents(botId, 0);
    await seedCalls(botId, sessionId, [
      {
        callId: "call_live",
        runId: "run_live",
        finished: false,
        base: 40_000,
        events: [STARTED, ...Array.from({ length: 400 }, () => delta("z".repeat(400))), RUNNING],
      },
      {
        callId: "call_done",
        runId: "run_done",
        finished: true,
        base: 10_000,
        events: [STARTED, RUNNING, COMPLETED],
      },
    ]);

    const boundedResponse = await api(`/api/bots/${botId}/agent-activity`);
    expect(boundedResponse.status).toBe(200);
    const bounded = ((await boundedResponse.json()) as { activity: AgentSnapshot[] }).activity;
    expect(bounded.map((snapshot) => snapshot.callId)).toEqual(["call_live"]);
    expect(bounded[0]!.events.length).toBeLessThanOrEqual(200);
    expect(bounded[0]!.truncated).toBe(true);

    const sinceResponse = await api(`/api/bots/${botId}/agent-activity?updatedSince=5000`);
    const since = ((await sinceResponse.json()) as { activity: AgentSnapshot[] }).activity;
    expect(since.map((snapshot) => snapshot.callId).sort()).toEqual(["call_done", "call_live"]);

    const fullResponse = await api(`/api/bots/${botId}/agent-activity?full=1`);
    const full = ((await fullResponse.json()) as { activity: AgentSnapshot[] }).activity;
    const done = full.find((snapshot) => snapshot.callId === "call_done")!;
    const live = full.find((snapshot) => snapshot.callId === "call_live")!;
    expect(done.events).toHaveLength(3);
    expect(done.truncated).toBeUndefined();
    expect(live.events).toHaveLength(402);
    expect(live.truncated).toBeUndefined();

    const invalid = await api(`/api/bots/${botId}/agent-activity?updatedSince=yesterday`);
    expect(invalid.status).toBe(400);
  });

  it("includes same-millisecond finishing events for updatedSince and advances cursor without limit starvation", async () => {
    const { botId, sessionId } = await seedActivityBot("same_ms");
    const T = 75_000;
    // Seed a finished call whose started and completed events share the exact
    // same `created_at` millisecond T (as happens on fast completions).
    await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO bot_sessions (hub_id, pi_id, title, created_at, last_used_at) VALUES (?, ?, 'Chat', 1, 1)",
        sessionId,
        `pi_${sessionId}`,
      );
      const insertCall = (
        callId: string,
        runId: string,
        createdAt: number,
        events: EventSpec[],
      ) => {
        state.storage.sql.exec(
          `INSERT OR IGNORE INTO bot_runs
             (id, bot_id, session_id, session_title, operation_id, status, paused, started_at, updated_at,
              usage_before_json, usage_per_conversation, connection_id, connection_kind, model_id, timezone, origin, finished_at)
           VALUES (?, ?, ?, 'Chat', ?, 'done', 0, ?, ?, '{}', 0, 'conn', 'gateway', 'model', 'UTC', 'chat', ?)`,
          runId,
          botId,
          sessionId,
          `op_${runId}`,
          createdAt,
          createdAt,
          createdAt,
        );
        events.forEach((event, index) => {
          state.storage.sql.exec(
            `INSERT OR REPLACE INTO bot_agent_activity
               (call_id, seq, ts, event_json, run_id, session_id, machine_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'machine_act', ?)`,
            callId,
            index + 1,
            createdAt,
            JSON.stringify(event),
            runId,
            sessionId,
            createdAt,
          );
        });
      };

      // First snapshot saw seq 1 at ms T; seq 2 (completed) then landed in the
      // same millisecond T and the run finished.
      insertCall("call_same_ms", "run_same_ms", T, [STARTED, COMPLETED]);
      // Several additional calls also finished at T to test bounded LIMIT behavior.
      insertCall("call_tie_a", "run_tie_a", T, [STARTED]);
      insertCall("call_tie_b", "run_tie_b", T, [STARTED]);
      insertCall("call_tie_c", "run_tie_c", T, [STARTED]);
    });

    const rpc = activityRpc(botId);

    // Incremental refresh with updatedSince = T must still return call_same_ms
    // including its terminal completed event.
    const sameMs = await rpc.listAgentActivity(botId, { updatedSince: T });
    const finished = sameMs.find((snapshot) => snapshot.callId === "call_same_ms");
    expect(finished).toBeDefined();
    expect(finished!.updatedAt).toBe(T);
    expect(finished!.events.map((entry) => [entry.seq, entry.event.kind, entry.event.state])).toEqual([
      [1, "started", undefined],
      [2, "status", "completed"],
    ]);

    // When a newer call lands at T + 1, strictly newer calls must outrank
    // repeated same-ms calls under a tight maxCalls limit so cursor makes progress.
    await seedCalls(botId, sessionId, [
      {
        callId: "call_newer",
        runId: "run_newer",
        finished: true,
        base: T + 1,
        events: [STARTED, COMPLETED],
      },
    ]);
    const tight = await rpc.listAgentActivity(botId, { updatedSince: T, maxCalls: 2 });
    expect(tight).toHaveLength(2);
    expect(tight[0]!.callId).toBe("call_newer");
    expect(tight[0]!.updatedAt).toBe(T + 2);
    // Higher max_seq at T breaks ties ahead of 1-event calls at T.
    expect(tight[1]!.callId).toBe("call_same_ms");

    // Once the client advances updatedSince to the newer call's updatedAt,
    // all calls from millisecond T are excluded.
    const nextCursor = Math.max(...tight.map((snapshot) => snapshot.updatedAt));
    expect(nextCursor).toBe(T + 2);
    const afterAdvance = await rpc.listAgentActivity(botId, { updatedSince: nextCursor });
    expect(afterAdvance.map((snapshot) => snapshot.callId)).toEqual(["call_newer"]);
  });
});
