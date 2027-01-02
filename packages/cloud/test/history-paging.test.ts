import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  decodeHistoryCursor,
  encodeHistoryCursor,
  type ApiEvent,
  type ApiHistory,
} from "@tinybots/protocol";
import { handleApi } from "../src/api/index";
import type { BotDO } from "../src/bot-do";
import { hubStub } from "./helpers";

interface SessionArg {
  id: string;
  title: string;
}

interface AgentSnapshot {
  callId: string;
  sessionId: string;
  runId: string | null;
  machineId: string;
  updatedAt: number;
  events: Array<{ seq: number; ts: number; event: { kind: string } }>;
  truncated?: true;
}

interface RawBot {
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: SessionArg): Promise<ApiHistory>;
  getHistoryPage(
    botId: string,
    session: SessionArg,
    query?: { limit?: number; before?: string | null; after?: string | null },
  ): Promise<ApiHistory>;
  getMessagesPage(
    botId: string,
    sessionId: string,
    offset: number,
    limit: number,
  ): Promise<ApiHistory["messages"]>;
  getHistoryPageDirect(
    botId: string,
    session: SessionArg,
    query?: { limit?: number; before?: string | null; after?: string | null },
  ): Promise<ApiHistory>;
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
  recordAgentEvent(machineId: string, frame: unknown): Promise<{ ok: boolean }>;
}

function rawBot(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

function botRpc(botId: string): RawBot {
  return rawBot(botId) as unknown as RawBot;
}

let counter = 0;

async function seedBot(name: string): Promise<{ botId: string; sessionId: string; session: SessionArg }> {
  const suffix = `${++counter}_${crypto.randomUUID().slice(0, 6)}`;
  const botId = `bot_p13_${name}_${suffix}`;
  const sessionId = `sess_p13_${name}_${suffix}`;
  const hub = hubStub("hub");
  await hub.createBot({ id: botId, name });
  await hub.createSession({ id: sessionId, botId, title: `${name} chat` });
  await botRpc(botId).listEvents(botId, 0);
  return { botId, sessionId, session: { id: sessionId, title: `${name} chat` } };
}

interface MessageSpec {
  id: string;
  createdAt: number;
  role?: "user" | "assistant";
  text?: string;
  outcome?: unknown;
  runId?: string;
}

async function seedMessages(botId: string, sessionId: string, specs: MessageSpec[]): Promise<void> {
  await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
    for (const spec of specs) {
      state.storage.sql.exec(
        `INSERT INTO bot_messages
           (id, session_id, role, text, blocks_json, via, interaction_json, own_words_json,
            source_kind, outcome_json, tool_use_json, run_id, created_at)
         VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
        spec.id,
        sessionId,
        spec.role ?? (spec.id.endsWith("_a") ? "assistant" : "user"),
        spec.text ?? `text ${spec.id}`,
        spec.outcome === undefined ? null : JSON.stringify(spec.outcome),
        spec.runId ?? null,
        spec.createdAt,
      );
    }
  });
}

function keys(messages: ApiHistory["messages"]): string[] {
  return messages.map((message) => `${message.createdAt}:${message.id}`);
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return handleApi(request, env, createExecutionContext(), { deviceId: "dev_test" });
}

describe("P1-3 history windows", () => {
  it("pages by (created_at, id) keyset: newest page first, then older pages without gaps or duplicates", async () => {
    const { botId, sessionId, session } = await seedBot("keyset");
    // 125 messages in 32 groups of same-millisecond timestamps (max 4 per ms).
    // Ids break the ties; rows are inserted shuffled so SQL ordering is proven.
    const specs: MessageSpec[] = [];
    for (let i = 0; i < 125; i += 1) {
      specs.push({
        id: `msg_${String(i).padStart(3, "0")}`,
        createdAt: 1_000 + Math.floor(i / 4),
        text: `message ${i}`,
      });
    }
    const shuffled = [...specs].sort((a, b) => (a.id < b.id ? 1 : -1));
    await seedMessages(botId, sessionId, shuffled);
    const expected = specs.map((spec) => `${spec.createdAt}:${spec.id}`);
    const stub = botRpc(botId);

    // Default page: newest HISTORY_PAGE_DEFAULT messages.
    const first = await stub.getHistoryPage(botId, session);
    expect(first.messages).toHaveLength(HISTORY_PAGE_DEFAULT);
    expect(keys(first.messages)).toEqual(expected.slice(125 - HISTORY_PAGE_DEFAULT));
    expect(first.hasOlder).toBe(true);
    expect(first.hasNewer).toBe(false);
    expect(first.snapshotSeq).toBe(first.lastSeq);
    expect(first.snapshotSeq).toBeGreaterThanOrEqual(0);
    expect(decodeHistoryCursor(first.oldestCursor!)).toEqual({
      createdAt: 1_000 + Math.floor(75 / 4),
      id: "msg_075",
    });
    expect(decodeHistoryCursor(first.newestCursor!)).toEqual({ createdAt: 1_000 + Math.floor(124 / 4), id: "msg_124" });

    // Older page from the oldest cursor.
    const second = await stub.getHistoryPage(botId, session, { before: first.oldestCursor });
    expect(second.messages).toHaveLength(50);
    expect(keys(second.messages)).toEqual(expected.slice(25, 75));
    expect(second.hasOlder).toBe(true);
    expect(second.hasNewer).toBe(true);
    expect(second.oldestCursor).toBe(encodeHistoryCursor(1_000 + Math.floor(25 / 4), "msg_025"));
    expect(second.newestCursor).toBe(encodeHistoryCursor(1_000 + Math.floor(74 / 4), "msg_074"));
    expect(second.snapshotSeq).toBeGreaterThanOrEqual(first.snapshotSeq!);

    // Last (partial) page.
    const third = await stub.getHistoryPage(botId, session, { before: second.oldestCursor });
    expect(third.messages).toHaveLength(25);
    expect(keys(third.messages)).toEqual(expected.slice(0, 25));
    expect(third.hasOlder).toBe(false);
    expect(third.hasNewer).toBe(true);
    expect(third.oldestCursor).toBe(encodeHistoryCursor(1_000, "msg_000"));

    // Nothing older than the first message.
    const past = await stub.getHistoryPage(botId, session, { before: third.oldestCursor });
    expect(past.messages).toEqual([]);
    expect(past.hasOlder).toBe(false);
    expect(past.hasNewer).toBe(false);
    expect(past.oldestCursor).toBeNull();
    expect(past.newestCursor).toBeNull();

    // The pages partition the whole chat exactly once, in order.
    const walked = [...third.messages, ...second.messages, ...first.messages];
    expect(keys(walked)).toEqual(expected);
    expect(new Set(walked.map((message) => message.id)).size).toBe(125);

    // A custom page size and the hard upper clamp.
    const small = await stub.getHistoryPage(botId, session, { limit: 7 });
    expect(small.messages).toHaveLength(7);
    expect(keys(small.messages)).toEqual(expected.slice(118));
    const huge = await stub.getHistoryPage(botId, session, { limit: 10_000 });
    expect(huge.messages).toHaveLength(HISTORY_PAGE_MAX);
    expect(huge.hasOlder).toBe(true);
    expect(keys(huge.messages)).toEqual(expected.slice(125 - HISTORY_PAGE_MAX));

    // Legacy no-argument full history is unchanged: every message, no window fields.
    const legacy = await stub.getHistory(botId, session);
    expect(legacy.messages).toHaveLength(125);
    expect(keys(legacy.messages)).toEqual(expected);
    expect("hasOlder" in legacy).toBe(false);
    expect("hasNewer" in legacy).toBe(false);
    expect("oldestCursor" in legacy).toBe(false);
    expect("newestCursor" in legacy).toBe(false);
    expect(legacy.snapshotSeq).toBe(huge.snapshotSeq);
  });

  it("after reads a forward tail new to the cursor and never claims to be an edit stream", async () => {
    const { botId, sessionId, session } = await seedBot("after");
    const specs: MessageSpec[] = [];
    for (let i = 0; i < 120; i += 1) {
      specs.push({ id: `m_${String(i).padStart(3, "0")}`, createdAt: 5_000 + i });
    }
    // Two messages sharing one millisecond: the id decides their order.
    specs.push({ id: "tie_b", createdAt: 4_000, text: "tie b" });
    specs.push({ id: "tie_a", createdAt: 4_000, text: "tie a" });
    await seedMessages(botId, sessionId, specs);
    const stub = botRpc(botId);

    const anchor = await stub.getHistoryPage(botId, session, { limit: 10 });
    expect(anchor.messages.at(-1)!.id).toBe("m_119");
    const cursor100 = encodeHistoryCursor(5_100, "m_100");

    const tail = await stub.getHistoryPage(botId, session, { after: cursor100, limit: 10 });
    expect(tail.messages.map((message) => message.id)).toEqual([
      "m_101",
      "m_102",
      "m_103",
      "m_104",
      "m_105",
      "m_106",
      "m_107",
      "m_108",
      "m_109",
      "m_110",
    ]);
    expect(tail.hasNewer).toBe(true);
    expect(tail.hasOlder).toBe(true);
    expect(tail.oldestCursor).toBe(encodeHistoryCursor(5_101, "m_101"));
    expect(tail.newestCursor).toBe(encodeHistoryCursor(5_110, "m_110"));

    const rest = await stub.getHistoryPage(botId, session, { after: tail.newestCursor, limit: 50 });
    expect(rest.messages.map((message) => message.id)).toEqual([
      "m_111",
      "m_112",
      "m_113",
      "m_114",
      "m_115",
      "m_116",
      "m_117",
      "m_118",
      "m_119",
    ]);
    expect(rest.hasNewer).toBe(false);
    const end = await stub.getHistoryPage(botId, session, { after: rest.newestCursor });
    expect(end.messages).toEqual([]);
    expect(end.hasNewer).toBe(false);

    // Same-millisecond tie: after tie_a the next key is tie_b, and before tie_b
    // the previous key is tie_a.
    const afterTie = await stub.getHistoryPage(botId, session, {
      after: encodeHistoryCursor(4_000, "tie_a"),
      limit: 1,
    });
    expect(afterTie.messages.map((message) => message.id)).toEqual(["tie_b"]);
    expect(afterTie.hasNewer).toBe(true);
    const beforeTie = await stub.getHistoryPage(botId, session, {
      before: encodeHistoryCursor(4_000, "tie_b"),
      limit: 1,
    });
    expect(beforeTie.messages.map((message) => message.id)).toEqual(["tie_a"]);
    expect(beforeTie.hasOlder).toBe(false);
    expect(beforeTie.hasNewer).toBe(true);

    // In-place edits (outcome_json) are not streamed by `after`; re-reading the
    // page that covers the row returns the changed value.
    const updatedOutcome = { status: "failed", text: "updated outcome" };
    await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE bot_messages SET outcome_json = ? WHERE id = ?",
        JSON.stringify(updatedOutcome),
        "m_095",
      );
    });
    const afterUpdate = await stub.getHistoryPage(botId, session, { after: cursor100, limit: 10 });
    expect(afterUpdate.messages.some((message) => message.id === "m_095")).toBe(false);
    const reRead = await stub.getHistoryPage(botId, session, { before: cursor100, limit: 10 });
    const changed = reRead.messages.find((message) => message.id === "m_095");
    expect(changed?.outcome).toEqual(updatedOutcome);
  });

  it("takes the window and snapshotSeq in one synchronous segment before the Hub await", async () => {
    const { botId, sessionId, session } = await seedBot("boundary");
    const specs: MessageSpec[] = [];
    for (let i = 0; i < 80; i += 1) {
      specs.push({ id: `b_${String(i).padStart(3, "0")}`, createdAt: 9_000 + i });
    }
    await seedMessages(botId, sessionId, specs);
    await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO bot_runs
           (id, bot_id, session_id, session_title, operation_id, status, paused, started_at, updated_at,
            usage_before_json, usage_per_conversation, connection_id, connection_kind, model_id, timezone, origin)
         VALUES ('run_b', ?, ?, 'boundary chat', 'op_b', 'running', 0, 1, 1, '{}', 0, 'conn', 'gateway', 'model', 'UTC', 'chat')`,
        botId,
        sessionId,
      );
      state.storage.sql.exec(
        "INSERT INTO bot_tool_calls (run_id, call_id, tool_name, status, created_at) VALUES ('run_b', 'call_b', 'agent_antigravity', 'started', 1)",
      );
    });
    const hub = hubStub("hub") as unknown as { setSessionPendingDelayForTests(ms: number | null): void };
    await hub.setSessionPendingDelayForTests(500);
    try {
      for (const query of [{ limit: 50 }, { limit: 50, before: encodeHistoryCursor(9_060, "b_060") }]) {
        const pending = botRpc(botId).getHistoryPage(botId, session, query);
        // Let the read reach the delayed Hub RPC: the SQLite snapshot is done.
        await new Promise((resolve) => setTimeout(resolve, 120));
        await seedMessages(botId, sessionId, [
          { id: `late_${query.before ? "older" : "new"}`, createdAt: query.before ? 8_500 : 9_999 },
        ]);
        const recorded = await botRpc(botId).recordAgentEvent("machine_b", {
          t: "call_event",
          m: "machine_b",
          id: "call_b",
          seq: query.before ? 2 : 1,
          ts: 100,
          event: { kind: "status", state: "running" },
        });
        expect(recorded.ok).toBe(true);
        const page = await pending;
        expect(page.messages.some((message) => message.id.startsWith("late_"))).toBe(false);
        // The event committed while the Hub RPC was in flight is beyond the boundary.
        const events = await botRpc(botId).listEvents(botId, 0);
        const newestEventSeq = Math.max(...events.map((event) => event.seq));
        expect(page.snapshotSeq).toBe(page.lastSeq);
        expect(page.snapshotSeq).toBeLessThan(newestEventSeq);
        expect(page.messages).toHaveLength(50);
      }
    } finally {
      await hub.setSessionPendingDelayForTests(null);
    }
  });
});

describe("P1-3 batched media on history paths", () => {
  async function withSqlCounter<T>(
    botId: string,
    fn: (instance: BotDO) => Promise<T>,
  ): Promise<{ result: T; statements: string[] }> {
    return await runInDurableObject(rawBot(botId) as never, async (instance, state) => {
      const sql = state.storage.sql as unknown as {
        exec: (query: string, ...args: unknown[]) => unknown;
      };
      const original = sql.exec.bind(sql);
      const statements: string[] = [];
      sql.exec = ((query: string, ...args: unknown[]) => {
        statements.push(String(query));
        return original(query, ...args);
      }) as typeof sql.exec;
      try {
        return { result: await fn(instance as unknown as BotDO), statements };
      } finally {
        delete (sql as { exec?: unknown }).exec;
      }
    });
  }

  it("reads images and attachments with one query each regardless of how many messages a page has", async () => {
    const { botId, sessionId, session } = await seedBot("media");
    const total = 120;
    const specs: MessageSpec[] = [];
    for (let i = 0; i < total; i += 1) {
      specs.push({ id: `mm_${String(i).padStart(3, "0")}`, createdAt: 3_000 + i });
    }
    await seedMessages(botId, sessionId, specs);
    await runInDurableObject(rawBot(botId) as never, async (_instance, state) => {
      for (let i = 0; i < total; i += 1) {
        const messageId = `mm_${String(i).padStart(3, "0")}`;
        state.storage.sql.exec(
          `INSERT INTO bot_images
             (id, session_id, run_id, message_id, call_id, mime_type, width, height, byte_length,
              caption, source_kind, source_label, data, created_at)
           VALUES (?, ?, 'run_m', ?, ?, 'image/png', 64, 48, 3, ?, 'computer', 'Mac', ?, ?)`,
          `img_${i}`,
          sessionId,
          messageId,
          `call_img_${i}`,
          `caption ${i}`,
          new Uint8Array([1, 2, 3]),
          3_000 + i,
        );
        state.storage.sql.exec(
          `INSERT INTO bot_attachments
             (id, session_id, message_id, queued_id, name, mime_type, kind, size, width, height,
              data, created_at, expires_at)
           VALUES (?, ?, ?, NULL, ?, 'text/plain', 'file', 3, NULL, NULL, ?, ?, NULL)`,
          `att_${i}`,
          sessionId,
          messageId,
          `file-${i}.txt`,
          new Uint8Array([4, 5, 6]),
          3_000 + i,
        );
      }
    });

    const mediaStatements = (statements: string[], table: string) =>
      statements.filter((statement) => new RegExp(`FROM\\s+${table}\\b`, "i").test(statement));

    const stub = botRpc(botId);

    // Paged history: newest 50 messages, every one with its image and attachment.
    const page = await withSqlCounter(botId, (instance) =>
      (instance as unknown as RawBot).getHistoryPage(botId, session, { limit: 50 }),
    );
    expect(page.result.messages).toHaveLength(50);
    expect(page.result.messages[0]!.id).toBe("mm_070");
    for (const message of page.result.messages) {
      const index = Number(message.id.slice(3));
      expect(message.images?.map((image) => image.id)).toEqual([`img_${index}`]);
      expect(message.images?.[0]!.caption).toBe(`caption ${index}`);
      expect(message.attachments?.map((attachment) => attachment.id)).toEqual([`att_${index}`]);
      expect(message.attachments?.[0]!.kind).toBe("file");
    }
    expect(mediaStatements(page.statements, "bot_images")).toHaveLength(1);
    expect(mediaStatements(page.statements, "bot_attachments")).toHaveLength(1);
    expect(page.statements.some((statement) => /message_id\s*=\s*\?/.test(statement))).toBe(false);

    // Legacy full history: 120 messages, still one query per media table.
    const legacy = await withSqlCounter(botId, (instance) =>
      (instance as unknown as RawBot).getHistory(botId, session),
    );
    expect(legacy.result.messages).toHaveLength(total);
    expect(legacy.result.messages.every((message) => message.images?.length === 1 && message.attachments?.length === 1)).toBe(true);
    expect(mediaStatements(legacy.statements, "bot_images")).toHaveLength(1);
    expect(mediaStatements(legacy.statements, "bot_attachments")).toHaveLength(1);

    // Export path (offset/limit pages, up to 100 rows): same batched reads.
    const exported = await withSqlCounter(botId, (instance) =>
      (instance as unknown as RawBot).getMessagesPage(botId, sessionId, 20, 100),
    );
    expect(exported.result).toHaveLength(100);
    expect(exported.result[0]!.id).toBe("mm_020");
    expect(exported.result.at(-1)!.id).toBe("mm_119");
    expect(exported.result.every((message) => message.images?.length === 1 && message.attachments?.length === 1)).toBe(true);
    expect(mediaStatements(exported.statements, "bot_images")).toHaveLength(1);
    expect(mediaStatements(exported.statements, "bot_attachments")).toHaveLength(1);

    // Sanity: the batched read matches the per-message helper's output for one message.
    const single = await stub.getHistory(botId, { id: sessionId, title: "media chat" });
    expect(single.messages.find((message) => message.id === "mm_000")?.images?.[0]).toMatchObject({
      id: "img_0",
      mimeType: "image/png",
      caption: "caption 0",
    });
  });
});

describe("P1-3 history route contract", () => {
  it("keeps GET without query full, serves windows with limit/before/after and rejects bad input", async () => {
    // Create bot and chat through the same API surface the route reads from.
    const createdBot = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "route-p13" }) });
    expect(createdBot.status).toBe(201);
    const botId = ((await createdBot.json()) as { bot: { id: string } }).bot.id;
    const createdSession = await api(`/api/bots/${botId}/sessions`, {
      method: "POST",
      body: JSON.stringify({ title: "route chat" }),
    });
    expect(createdSession.status).toBe(201);
    const sessionId = ((await createdSession.json()) as { session: { id: string } }).session.id;
    await botRpc(botId).listEvents(botId, 0);
    const specs: MessageSpec[] = [];
    for (let i = 0; i < 65; i += 1) {
      specs.push({ id: `r_${String(i).padStart(3, "0")}`, createdAt: 7_000 + i });
    }
    await seedMessages(botId, sessionId, specs);
    const path = `/api/bots/${botId}/sessions/${sessionId}/messages`;

    const legacyResponse = await api(path);
    expect(legacyResponse.status).toBe(200);
    const legacy = (await legacyResponse.json()) as ApiHistory;
    expect(legacy.messages).toHaveLength(65);
    expect(legacy.hasOlder).toBeUndefined();
    expect(legacy.oldestCursor).toBeUndefined();
    expect(legacy.coverage).toBeUndefined();

    const firstResponse = await api(`${path}?limit=20`);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as ApiHistory;
    expect(first.messages).toHaveLength(20);
    expect(first.messages[0]!.id).toBe("r_045");
    expect(first.hasOlder).toBe(true);
    expect(first.hasNewer).toBe(false);
    expect(first.coverage).toBe("latest");
    expect(first.snapshotSeq).toBeTypeOf("number");

    const olderResponse = await api(`${path}?limit=20&before=${encodeURIComponent(first.oldestCursor!)}`);
    expect(olderResponse.status).toBe(200);
    const older = (await olderResponse.json()) as ApiHistory;
    expect(older.messages.map((message) => message.id)).toEqual(
      Array.from({ length: 20 }, (_value, index) => `r_${String(25 + index).padStart(3, "0")}`),
    );
    expect(older.coverage).toBe("older");

    const partialAfterResponse = await api(
      `${path}?limit=5&after=${encodeURIComponent(encodeHistoryCursor(7_000 + 50, "r_050"))}`,
    );
    expect(partialAfterResponse.status).toBe(200);
    const partialAfter = (await partialAfterResponse.json()) as ApiHistory;
    expect(partialAfter.hasNewer).toBe(true);
    expect(partialAfter.coverage).toBe("older");

    const tailResponse = await api(`${path}?limit=5&after=${encodeURIComponent(encodeHistoryCursor(7_000 + 59, "r_059"))}`);
    expect(tailResponse.status).toBe(200);
    const tail = (await tailResponse.json()) as ApiHistory;
    expect(tail.messages.map((message) => message.id)).toEqual(["r_060", "r_061", "r_062", "r_063", "r_064"]);
    expect(tail.hasNewer).toBe(false);
    expect(tail.coverage).toBe("latest");

    // Default page size when only a cursor is present.
    const defaulted = (await (await api(`${path}?before=${encodeURIComponent(encodeHistoryCursor(7_050, "r_050"))}`)).json()) as ApiHistory;
    expect(defaulted.messages).toHaveLength(HISTORY_PAGE_DEFAULT);
    expect(defaulted.messages.at(-1)!.id).toBe("r_049");

    // Bad input never reaches the DO.
    for (const query of [
      "limit=abc",
      "limit=-1",
      "limit=",
      "before=not-a-cursor",
      "after=123%3A",
      "before=1%3Aa&after=2%3Ab",
    ]) {
      const response = await api(`${path}?${query}`);
      expect(response.status, query).toBe(400);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code, query).toBe("invalid_request");
    }
  });
});
