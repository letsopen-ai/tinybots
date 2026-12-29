import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { ApiDreamStatus, ApiMemoryBatch, ApiMemoryBatchUndo } from "@tinybots/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { HubDO } from "../src/hub-do";
import type { HubStore, MemoryRecord } from "../src/hub/store";
import { MEMORY_RETENTION_MS } from "../src/hub/store";
import { resolvedDates, unclearDate } from "../src/memory/dates";
import {
  DREAM_MAX_MESSAGES,
  DREAM_MORE_REST_MS,
  DREAM_QUIET_MS,
  DREAM_REST_MS,
  DREAM_RETRY_MS,
  dreamPrompt,
  firstDreamState,
  gatherDream,
  memoriesForDream,
  pendingDream,
  readDreamDraft,
  type DreamEvidence,
  type DreamForgotten,
  type DreamMessage,
  type DreamOp,
  type DreamState,
} from "../src/memory/dream";
import { api, get, inBot, setupBot, waitUntil, type Setup } from "./deck-helpers";
import { hubStub } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
type Row = Record<string, string | number | null>;
type Hub = {
  store: HubStore;
  alarm(): Promise<void>;
  setTestNow(now: number | null): void;
};

const inHub = <T>(fn: (hub: Hub, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(hubStub("hub") as never, async (hub: HubDO, state: DurableObjectState) =>
    fn(hub as unknown as Hub, state),
  ) as Promise<T>;
const hubRows = (query: string, ...params: string[]) =>
  inHub((_hub, state) => state.storage.sql.exec<Row>(query, ...params).toArray());
const intents = (s: Setup) =>
  hubRows("SELECT * FROM due_intents WHERE bot_id = ? AND kind = 'memory.dream'", s.botId);
const dreamState = (s: Setup) =>
  inBot(s.raw, (_bot, state) =>
    JSON.parse(
      state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one().v,
    ) as DreamState,
  );
const modelCalls = (s: Setup) =>
  inBot(s.raw, (_bot, state) =>
    state.storage.sql.exec("SELECT id FROM bot_model_requests").toArray().length,
  );
const batches = async (s: Setup) =>
  (await get<{ batches: ApiMemoryBatch[] }>(`/api/bots/${s.botId}/memory-batches`)).batches;
const texts = async (s: Setup) =>
  (await s.hub.listMemories({ scope: "bot", botId: s.botId })).map((memory) => memory.text).sort();

/** The owner writes, the bot answers, and the Hub hears that there is something to read. */
async function say(s: Setup, text: string, timeZone = "Europe/Oslo"): Promise<string> {
  await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "text", text: "Noted." }]));
  const clientId = `msg_${crypto.randomUUID()}`;
  await inBot(s.raw, (bot) =>
    bot.sendMessage({
      botId: s.botId, sessionId: s.ids.main!, sessionTitle: "main", text, clientId, timeZone,
    }),
  );
  await waitUntil(() =>
    inBot(s.raw, (_bot, state) =>
      state.storage.sql
        .exec("SELECT id FROM bot_runs WHERE status <> 'done'")
        .toArray().length === 0,
    ),
  );
  await waitUntil(async () => String((await intents(s))[0]?.revision).includes(clientId));
  return clientId;
}

const wake = (s: Setup, revision: string) =>
  inBot(s.raw, (bot) =>
    bot.runDueIntent({ botId: s.botId, kind: "memory.dream", subjectId: s.botId, revision }),
  );

/** Runs the pending Dream with this model answer, and waits until it is over. */
async function dream(s: Setup, answer: unknown): Promise<void> {
  const text = typeof answer === "string" ? answer : JSON.stringify({ changes: answer });
  await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "text", text }]));
  await wake(s, String((await intents(s))[0]!.revision));
  await waitUntil(async () => (await dreamState(s)).tries === 0);
}

const add = (text: string, quote: string, message = "m1") => ({
  op: "add", kind: "fact", text, evidence: [{ message, quote }],
});

const save = (s: Setup, text: string, author: "bot" | "owner" = "bot") =>
  s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text, author, authorBotId: s.botId } as never);

const cite = (at = Date.now(), extra: Partial<DreamEvidence> = {}): DreamEvidence[] => [
  { sessionId: "s", messageId: "m", start: 0, end: 5, at, ...extra },
];

async function commit(s: Setup, ops: DreamOp[], from = crypto.randomUUID()) {
  const base = (await s.hub.readDreamBase(s.botId))!;
  return s.hub.commitDream({
    botId: s.botId, version: base.version, fromMessage: from,
    through: { at: 5, id: "last" }, messageCount: 1, modelId: "fake-model", ops,
  });
}
const committed = async (s: Setup, ops: DreamOp[]) => {
  const result = await commit(s, ops);
  if (result.status !== "committed") throw new Error(result.status);
  return result.batch;
};
const undo = async (s: Setup, id: string) => {
  const response = await api(`/api/bots/${s.botId}/memory-batches/${id}/undo`, {});
  expect(response.status).toBe(200);
  return (await response.json()) as ApiMemoryBatchUndo;
};

const message = (text: string, extra: Partial<DreamMessage> = {}): DreamMessage => ({
  id: "msg_1", sessionId: "s", at: Date.parse("2026-12-28T10:00:00Z"), timeZone: "UTC", text, ...extra,
});
const memory = (id: string, extra: Partial<MemoryRecord> = {}) =>
  ({ id, kind: "fact", text: `Text ${id}`, author: "bot", updatedAt: 1, ...extra }) as MemoryRecord;

afterEach(() => inHub((hub) => hub.setTestNow(null)));

describe("when to dream", () => {
  it("W1 asks for one wake-up after an owner message and for none before", async () => {
    const s = await setupBot("dream_w1");
    expect(await intents(s)).toEqual([]);
    const id = await say(s, "I moved to Oslo last spring.");
    const [row] = await intents(s);
    const at = await inBot(s.raw, (_bot, state) =>
      state.storage.sql.exec<{ at: number }>("SELECT created_at AS at FROM bot_messages WHERE id = ?", id).one().at,
    );
    expect(row).toMatchObject({ subject_id: s.botId, due_at: at + DREAM_QUIET_MS, attempts: 0 });
    expect(JSON.stringify(row)).not.toContain("Oslo");
  });

  it("W2 waits for quiet, but not longer than a day, and rests after each time", async () => {
    const s = await setupBot("dream_w2");
    await inBot(s.raw, (_bot, state) => {
      const sql = state.storage.sql;
      const base: DreamState = { cursor: { at: 0, id: "" }, notBefore: 0, tries: 0, triedLast: "", triedAt: 0 };
      const insert = (id: string, at: number, source: string | null, role = "user") =>
        sql.exec(
          "INSERT INTO bot_messages (id, session_id, role, text, source_kind, created_at) VALUES (?, 's', ?, 'x', ?, ?)",
          id, role, source, at,
        );
      // None of these is the owner's typed text.
      const others = ["owner_button", "work_brief", "work_note", "routine", "maintenance", "party_owner", "party_peer", null];
      others.forEach((source, index) => insert(`o${index}`, 10 + index, source));
      insert("reply", 50, "owner_chat", "assistant");
      expect(pendingDream(sql, "b", base)).toBeNull();

      insert("a", 1_000, "owner_chat");
      insert("b", 1_000 + HOUR, "owner_form_value");
      const due = (patch: Partial<DreamState> = {}) => pendingDream(sql, "b", { ...base, ...patch })?.dueAt;
      expect(due()).toBe(1_000 + HOUR + DREAM_QUIET_MS);
      insert("c", 1_000 + 25 * HOUR, "owner_chat");
      expect(due()).toBe(1_000 + DAY);
      expect(due({ notBefore: 3 * DAY })).toBe(3 * DAY);
      expect(due({ cursor: { at: 1_000 + HOUR, id: "b" } })).toBe(1_000 + 25 * HOUR + DREAM_QUIET_MS);
      expect(due({ cursor: { at: 1_000 + 25 * HOUR, id: "c" } })).toBeUndefined();

      const tried = (tries: number) => due({ tries, triedLast: "c", triedAt: 5 * DAY });
      expect([1, 2, 3].map(tried)).toEqual(DREAM_RETRY_MS.map((wait) => 5 * DAY + wait));
      expect(tried(4)).toBeUndefined();
      insert("d", 1_001 + 25 * HOUR, "owner_chat");
      expect(tried(4)).toBe(1_000 + DAY);
      sql.exec("DELETE FROM bot_messages");
    });
  });

  it("W3 never reads what was stored before the upgrade", async () => {
    const s = await setupBot("dream_w3");
    await inBot(s.raw, (_bot, state) => {
      state.storage.sql.exec(`
        DELETE FROM bot_kv WHERE k = 'dream_state';
        ALTER TABLE bot_messages DROP COLUMN source_kind;
        INSERT INTO bot_messages (id, session_id, role, text, created_at) VALUES ('old', 's', 'user', 'Old words', 5);
      `);
    });
    await evictDurableObject(s.raw);
    expect((await dreamState(s)).cursor).toEqual({ at: 5, id: "old" });
    expect(await intents(s)).toEqual([]);
    await inBot(s.raw, (_bot, state) => expect(firstDreamState(state.storage.sql).cursor.id).toBe("old"));
  });

  it("W4 stops when automatic memory is off, and does not read that time later", async () => {
    const s = await setupBot("dream_w4");
    await say(s, "I keep bees in the garden.");
    await s.hub.updateBot(s.botId, { autoMemory: false });
    expect(await intents(s)).toEqual([]);
    await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "text", text: "Ok." }]));
    await s.send("main", "Written while it is off.");
    await waitUntil(async () => {
      const { cursor } = await dreamState(s);
      return inBot(s.raw, (_bot, state) =>
        state.storage.sql.exec("SELECT 1 FROM bot_messages WHERE id = ? AND text LIKE '%while%'", cursor.id).toArray().length === 1,
      );
    });
    expect(await intents(s)).toEqual([]);
    await s.hub.updateBot(s.botId, { autoMemory: true });
    await waitUntil(async () =>
      inBot(s.raw, (_bot, state) => pendingDream(state.storage.sql, s.botId, firstDreamState(state.storage.sql)) === null),
    );
    expect(await intents(s)).toEqual([]);
    const id = await say(s, "I sold the bees.");
    await dream(s, [add("Sold their bees", "sold the bees")]);
    expect(await texts(s)).toEqual(["Sold their bees"]);
    expect((await batches(s))[0]).toMatchObject({ messageCount: 1 });
    expect((await dreamState(s)).cursor.id).toBe(id);
  });
});

describe("the switch", () => {
  it("W5 drops unread words when automatic memory is turned off and on again", async () => {
    const s = await setupBot("dream_w5");
    const before = await say(s, "I keep bees in the garden.");
    await s.hub.updateBot(s.botId, { autoMemory: false });
    await s.hub.updateBot(s.botId, { autoMemory: true });
    await waitUntil(async () => (await dreamState(s)).cursor.id === before);
    await waitUntil(async () => (await intents(s)).length === 0);
    await say(s, "I sold the bees.");
    await dream(s, []);
    expect(await batches(s)).toEqual([]);
  });
});

describe("what a dream reads", () => {
  const fill = (s: Setup, rows: [id: string, at: number, text: string, own?: string[]][]) =>
    inBot(s.raw, (_bot, state) => {
      state.storage.sql.exec("DELETE FROM bot_messages");
      for (const [id, at, text, own] of rows) {
        state.storage.sql.exec(
          "INSERT INTO bot_messages (id, session_id, role, text, source_kind, own_words_json, created_at) VALUES (?, 's', 'user', ?, ?, ?, ?)",
          id, text, own ? "owner_form_value" : "owner_chat", own ? JSON.stringify(own) : null, at,
        );
      }
    });
  const gather = (s: Setup, cursor = { at: 0, id: "" }, forgotten: Partial<DreamForgotten> = {}) =>
    inBot(s.raw, (_bot, state) => gatherDream(state.storage.sql, cursor, { messages: [], runs: [], ...forgotten }));

  it("G1 takes at most 24 messages, oldest first, and says when more are left", async () => {
    const s = await setupBot("dream_g1");
    await fill(s, Array.from({ length: 30 }, (_, i) => [`m${String(i).padStart(2, "0")}`, 100 + i, `Text ${i}`]));
    const first = (await gather(s))!;
    expect(first.messages).toHaveLength(DREAM_MAX_MESSAGES);
    expect(first).toMatchObject({ through: { at: 123, id: "m23" }, more: true });
    const rest = (await gather(s, first.through))!;
    expect(rest.messages.map((item) => item.id)).toEqual(["m24", "m25", "m26", "m27", "m28", "m29"]);
    expect(rest).toMatchObject({ through: { at: 129, id: "m29" }, more: false });
    expect(await gather(s, rest.through)).toBeNull();
  });

  it("G2 stays under 8,000 tokens and reads the first part of a message that can never fit", async () => {
    const s = await setupBot("dream_g2");
    const long = "word ".repeat(4_000).trim();
    await fill(s, [["a", 1, long], ["b", 2, "word ".repeat(40_000)], ["c", 3, long], ["d", 4, "Short"]]);
    const first = (await gather(s))!;
    expect(first.messages.map((item) => item.id)).toEqual(["a"]);
    expect(first).toMatchObject({ through: { id: "a" }, more: true });
    const second = (await gather(s, first.through))!;
    expect(second.messages.map((item) => item.id)).toEqual(["b"]);
    expect(second.messages[0]!.text).toHaveLength(32_000);
    expect(second).toMatchObject({ through: { id: "b" }, more: true });
    expect((await gather(s, second.through))!.messages.map((item) => item.id)).toEqual(["c", "d"]);
    // Text without spaces costs a token for each character.
    await fill(s, [["han", 1, "\u5b57".repeat(20_000)]]);
    const [han] = (await gather(s))!.messages;
    expect(han!.text.length).toBeGreaterThan(7_000);
    expect(han!.text.length).toBeLessThanOrEqual(8_000);
  });

  it("G3 reads only the owner's words of a form, and not the messages behind a forgotten memory", async () => {
    const s = await setupBot("dream_g3");
    await fill(s, [
      ["a", 1, "Forget that I live in Oslo"],
      ["b", 2, "Answers: Oslo label, my typed words", ["my typed words"]],
      ["c", 3, "Answers: only a choice", []],
    ]);
    const input = (await gather(s, undefined, { messages: ["a"] }))!;
    expect(input.messages.map((item) => [item.id, item.text])).toEqual([["b", "my typed words"]]);
    expect(input).toMatchObject({ through: { id: "c" }, more: false });
    await inBot(s.raw, (_bot, state) => void state.storage.sql.exec("UPDATE bot_messages SET run_id = 'run_b' WHERE id = 'b'"));
    // Older unread messages stay readable.
    expect((await gather(s, undefined, { runs: ["run_b"] }))!.messages.map((item) => item.id)).toEqual(["a"]);
  });

  it("G4 shows the day in the owner's time zone, and no ids or other fields", () => {
    const prompt = dreamPrompt(
      [message("Hello there", { id: "msg_private", sessionId: "sess_private", at: Date.parse("2026-12-28T23:30:00Z"), timeZone: "Asia/Tokyo" })],
      [memory("mem_private"), memory("mem_fixed", { author: "owner" }), memory("mem_old", { author: null })],
    );
    expect(JSON.parse(prompt)).toEqual({
      memories: [
        { memory: "k1", kind: "fact", text: "Text mem_private" },
        { memory: "k2", kind: "fact", text: "Text mem_fixed", fixed: true },
        { memory: "k3", kind: "fact", text: "Text mem_old", fixed: true },
      ],
      messages: [{ message: "m1", sent: "2026-12-29 Tuesday", text: "Hello there" }],
    });
    const many = Array.from({ length: 200 }, (_, i) => memory(`mem_${i}`, { updatedAt: i, text: "word ".repeat(59) }));
    const shown = memoriesForDream(many);
    expect(shown.length).toBeGreaterThan(20);
    expect(shown.length).toBeLessThan(100);
    expect(shown[0]!.id).toBe("mem_199");
  });
});

describe("what a dream may change", () => {
  const messages = [message("I live in Oslo now. My flight is tomorrow at 14:30, ok?")];
  const memories = [memory("mem_a"), memory("mem_b", { author: "owner" }), memory("mem_c", { author: null })];
  const read = (change: unknown, from = messages) =>
    readDreamDraft(JSON.stringify({ changes: [change] }), from, memories);

  it("R1 keeps a change with an exact quote, and stores only where it is", () => {
    const op = { op: "add", kind: "fact", text: "  Lives in\n Oslo ", evidence: [{ message: "m1", quote: "live in Oslo" }] };
    expect(read(op)).toEqual([
      {
        op: "add", kind: "fact", text: "Lives in Oslo",
        evidence: [{ sessionId: "s", messageId: "msg_1", at: messages[0]!.at, start: 2, end: 14 }],
      },
    ]);
    const fenced = "Here it is:\n```json\n" + JSON.stringify({ changes: [op] }) + "\n```";
    expect(readDreamDraft(fenced, messages, memories)).toHaveLength(1);
    expect(read({ ...op, op: "update", memory: "k1" })).toMatchObject([{ op: "update", memoryId: "mem_a" }]);
    expect(read({ ...op, op: "remove", memory: "k1" })).toMatchObject([{ op: "remove", memoryId: "mem_a" }]);
  });

  it("R2 leaves out a change that breaks a rule", () => {
    const ok = { op: "add", kind: "fact", text: "Lives in Oslo", evidence: [{ message: "m1", quote: "live in Oslo" }] };
    const quote = (value: unknown, name = "m1") => ({ ...ok, evidence: [{ message: name, quote: value }] });
    const bad: [string, unknown][] = [
      ["no evidence", { ...ok, evidence: [] }],
      ["evidence is missing", { ...ok, evidence: undefined }],
      ["quote was changed", quote("Live in Oslo")],
      ["one of two quotes is wrong", { ...ok, evidence: [...ok.evidence, { message: "m1", quote: "live in Bergen" }] }],
      ["quote proves nothing", quote("ok?")],
      ["unknown message", quote("live in Oslo", "m2")],
      ["message zero", quote("live in Oslo", "m0")],
      ["unknown kind", { ...ok, kind: "soul" }],
      ["unknown action", { ...ok, op: "global" }],
      ["empty text", { ...ok, text: " " }],
      ["long text", { ...ok, text: "x".repeat(1_001) }],
      ["secret", { ...ok, text: "The password is hunter14secret", evidence: [{ message: "m1", quote: "tomorrow at 14:30" }] }],
      ["owner's memory", { ...ok, op: "update", memory: "k2" }],
      ["memory of unknown author", { ...ok, op: "remove", memory: "k3" }],
      ["memory it was not shown", { ...ok, op: "remove", memory: "k4" }],
      ["real id", { ...ok, op: "remove", memory: "mem_a" }],
      ["relative date", { ...ok, text: "Flies tomorrow" }],
      ["wrong date", { ...ok, text: "Flies on 2026-12-30", evidence: [{ message: "m1", quote: "flight is tomorrow" }] }],
      ["invented number", { ...ok, text: "Lives at 12 Oslo" }],
      ["not an object", null],
    ];
    for (const [name, change] of bad) expect(read(change), name).toEqual([]);
    const secret = [message("my password is hunter2secret and more")];
    expect(read({ op: "remove", memory: "k1", evidence: [{ message: "m1", quote: "password is hunter2secret" }] }, secret)).toEqual([]);
    expect(
      read({ ...ok, text: "Flies on 2026-12-29 at 14:30", evidence: [{ message: "m1", quote: "flight is tomorrow at 14:30" }] }),
    ).toHaveLength(1);
  });

  it("R3 takes at most eight changes, one per memory, and null for another format", () => {
    const one = { op: "remove", memory: "k1", evidence: [{ message: "m1", quote: "live in Oslo" }] };
    expect(readDreamDraft(JSON.stringify({ changes: [one, one] }), messages, memories)).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) => ({
      op: "add", kind: "fact", text: `Fact ${"abcdefghijkl"[i]}`, evidence: one.evidence,
    }));
    const refused = {};
    expect(readDreamDraft(JSON.stringify({ changes: many }), messages, memories, refused)).toHaveLength(8);
    expect(refused).toEqual({ too_many: 4 });
    for (const answer of ["", "No changes.", "[]", '{"changes":"none"}', '{"changes":[']) {
      expect(readDreamDraft(answer, messages, memories), answer).toBeNull();
    }
  });

  it("R4 works out dates from the day of the message", () => {
    const monday = "2026-12-28";
    const cases: [string, string[]][] = [
      ["today", ["2026-12-28"]],
      ["Tomorrow!", ["2026-12-29"]],
      ["the day after tomorrow", ["2026-12-30"]],
      ["yesterday", ["2026-12-27"]],
      ["in 5 days", ["2027-01-02"]],
      ["in two weeks", ["2027-01-11"]],
      ["a week ago", ["2026-12-21"]],
      ["this Friday", ["2027-01-01"]],
      ["March 3rd, 2027", ["2027-03-03"]],
      ["3 Sept 2027", ["2027-09-03"]],
      ["2027-02-14 and 2027年3月5日", ["2027-02-14", "2027-03-05"]],
      ["明天", ["2026-12-29"]],
      ["3天后", ["2026-12-31"]],
      // Not clear enough to turn into one day.
      ["next Friday", []],
      ["on Friday", []],
      ["this Monday", []],
      ["March 3", []],
      ["2027-02-30", []],
      ["next month", []],
      ["大后天", []],
    ];
    for (const [text, dates] of cases) expect([...resolvedDates(text, monday)], text).toEqual(dates);
    for (const text of ["Flies tomorrow", "Moves next month", "Meets on Friday", "Left 3 years ago", "明天去北京", "下周出差"]) {
      expect(unclearDate(text), text).toBe(true);
    }
    for (const text of ["Runs every Friday", "Swims on Mondays", "Moves on 2027-01-02", "每天跑步"]) {
      expect(unclearDate(text), text).toBe(false);
    }
  });
});

describe("a whole dream", () => {
  it("E1 runs from the alarm, saves with a trace, and leaves no wake-up behind", async () => {
    const s = await setupBot("dream_e1");
    const id = await say(s, "I just moved to Oslo, and my sister visits tomorrow.");
    const epoch = await s.hub.getMemoryEpoch(s.botId);
    const calls = await modelCalls(s);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo" }).format(Date.now() + DAY);
    await inBot(s.raw, (bot) =>
      bot.scriptTurns([
        {
          kind: "text",
          text: JSON.stringify({ changes: [add("Lives in Oslo", "moved to Oslo"), add(`Sister visits on ${day}`, "my sister visits tomorrow")] }),
          usage: { input: 900, output: 40 },
        },
      ]),
    );
    const due = Number((await intents(s))[0]!.due_at);
    await inHub(async (hub) => {
      hub.setTestNow(due - 1);
      await hub.alarm();
    });
    expect(await modelCalls(s)).toBe(calls);
    await inHub(async (hub) => {
      hub.setTestNow(due);
      await hub.alarm();
      hub.setTestNow(null);
    });
    await waitUntil(async () => (await intents(s)).length === 0);

    expect(await modelCalls(s)).toBe(calls + 1);
    expect(await texts(s)).toEqual(["Lives in Oslo", `Sister visits on ${day}`]);
    const [saved] = (await s.hub.listMemories({ scope: "bot", botId: s.botId })).filter((item) => item.text === "Lives in Oslo");
    expect(saved).toMatchObject({ author: "bot", authorBotId: s.botId, sourceMsgId: id, sourceSessionId: s.ids.main, sourceRunId: null });
    const [batch] = await batches(s);
    expect(batch).toMatchObject({ botId: s.botId, modelId: "tinybot-fake", messageCount: 1, undoneAt: null });
    expect(batch!.changes[0]).toEqual({
      action: "added", memory: expect.objectContaining({ text: "Lives in Oslo" }), previous: null,
      evidence: [{ sessionId: s.ids.main, messageId: id, start: 7, end: 20 }],
      current: true,
    });
    // Only adding does not rebuild a prompt.
    expect(await s.hub.getMemoryEpoch(s.botId)).toBe(epoch);
    expect(await hubRows("SELECT input_tokens, output_tokens, model_id FROM usage_records WHERE bot_id = ? AND run_id LIKE 'dream_%'", s.botId)).toEqual([
      { input_tokens: expect.any(Number), output_tokens: expect.any(Number), model_id: "tinybot-fake" },
    ]);
    const stored = JSON.stringify(await hubRows("SELECT * FROM memory_batches")) + JSON.stringify(await hubRows("SELECT * FROM memory_batch_ops"));
    expect(stored).not.toMatch(/Oslo|sister/i);

    // The next one waits six hours, also when the owner is quiet much earlier.
    const before = Date.now();
    await say(s, "One more thing I like is tea.");
    expect(Number((await intents(s))[0]!.due_at)).toBeGreaterThan(before + DREAM_REST_MS - MIN);
  });

  it("E2 plans the next try before it asks the model, and keeps the messages when it fails", async () => {
    const s = await setupBot("dream_e2");
    await say(s, "I moved to Oslo.");
    await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "error", message: "provider down" }]));
    const first = String((await intents(s))[0]!.revision);
    const before = Date.now();
    await wake(s, first);
    const [planned] = await intents(s);
    expect(planned!.revision).not.toBe(first);
    expect(Number(planned!.due_at)).toBeGreaterThanOrEqual(before + DREAM_RETRY_MS[0]);
    expect((await dreamState(s)).tries).toBe(1);
    await waitUntil(async () => (await inBot(s.raw, (_bot, state) => state.storage.sql.exec("SELECT id FROM bot_script_queue").toArray())).length === 0);

    // A restart in the middle loses nothing: the Hub still has the next try.
    await evictDurableObject(s.raw);
    await inBot(s.raw, (bot) => bot.configureTestModel());
    const calls = await modelCalls(s);
    await wake(s, first);
    expect(await modelCalls(s)).toBe(calls);
    expect((await dreamState(s)).tries).toBe(1);
    expect(await intents(s)).toHaveLength(1);
    await dream(s, [add("Lives in Oslo", "moved to Oslo")]);
    expect(await texts(s)).toEqual(["Lives in Oslo"]);
    expect(await intents(s)).toEqual([]);
  });

  it("E3 moves on after an answer it can not read, without a second call", async () => {
    const s = await setupBot("dream_e3");
    const id = await say(s, "I moved to Oslo.");
    await dream(s, "I would rather not.");
    expect((await dreamState(s)).cursor.id).toBe(id);
    expect(await batches(s)).toEqual([]);
    expect(await intents(s)).toEqual([]);
  });

  it("E4 respects the daily limit and never uses another model connection", async () => {
    const s = await setupBot("dream_e4");
    await say(s, "I moved to Oslo.");
    await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "text", text: '{"changes":[]}' }]));
    const calls = await modelCalls(s);
    const cursor = (await dreamState(s)).cursor;
    const attempt = async () => {
      const tries = (await dreamState(s)).tries;
      await wake(s, String((await intents(s))[0]!.revision));
      expect((await dreamState(s)).tries).toBe(tries + 1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await modelCalls(s)).toBe(calls);
      expect((await dreamState(s)).cursor).toEqual(cursor);
    };
    await s.hub.saveUsageSettings({ dailyLimit: { kind: "tokens", amount: 1 }, hardStop: true });
    await s.hub.recordUsage({ dayUtc: new Date().toISOString().slice(0, 10), botId: s.botId, connectionKind: "ai_gateway", modelId: "fake-model", inputTokens: 5 });
    try {
      await attempt();
    } finally {
      await s.hub.saveUsageSettings({ dailyLimit: null, hardStop: false });
    }
    await s.hub.updateBot(s.botId, { modelConnectionId: null });
    await attempt();
  });

  it("E5 takes a lost answer from the Hub instead of asking the model again", async () => {
    const s = await setupBot("dream_e5");
    const id = await say(s, "I moved to Oslo.");
    await s.hub.commitDream({
      botId: s.botId, version: (await s.hub.readDreamBase(s.botId))!.version, fromMessage: "",
      through: { at: Date.now(), id }, messageCount: 1, modelId: "fake-model",
      ops: [{ op: "add", kind: "fact", text: "Lives in Oslo", evidence: cite() }],
    });
    const calls = await modelCalls(s);
    await dream(s, [add("Lives in the north", "moved to Oslo")]);
    expect(await modelCalls(s)).toBe(calls);
    expect(await texts(s)).toEqual(["Lives in Oslo"]);
    expect((await dreamState(s)).cursor.id).toBe(id);
  });

  it("E6 comes back within the hour when messages were left, and after six hours otherwise", async () => {
    const s = await setupBot("dream_e6");
    await say(s, "The first of many.");
    await inBot(s.raw, (_bot, state) => {
      for (let i = 0; i < DREAM_MAX_MESSAGES; i += 1) {
        state.storage.sql.exec(
          "INSERT INTO bot_messages (id, session_id, role, text, source_kind, created_at) VALUES (?, ?, 'user', 'More words', 'owner_chat', ?)",
          `extra_${i}`, s.ids.main!, 1_000 + i,
        );
      }
    });
    const id = await say(s, "The last one.");
    await dream(s, []);
    const rest = (await dreamState(s)).notBefore - Date.now();
    expect(rest).toBeGreaterThan(DREAM_MORE_REST_MS - MIN);
    expect(rest).toBeLessThanOrEqual(DREAM_MORE_REST_MS);
    await waitUntil(async () => (await intents(s)).length === 1);
    await dream(s, []);
    expect((await dreamState(s)).cursor.id).toBe(id);
    expect((await dreamState(s)).notBefore - Date.now()).toBeGreaterThan(DREAM_REST_MS - MIN);
  });
});

describe("what the owner hears about it", () => {
  const status = (s: Setup) => get<ApiDreamStatus>(`/api/bots/${s.botId}/dream`);
  const settle = async (s: Setup) =>
    waitUntil(() => inBot(s.raw, (_bot, state) =>
      state.storage.sql.exec("SELECT v FROM bot_kv WHERE k = 'dream_report'").toArray().length === 1));

  it("S1 says when and why it failed, when it tries again, and forgets that after a good one", async () => {
    const s = await setupBot("dream_s1");
    expect(await status(s)).toEqual({ failure: null, refused: null });
    await say(s, "I moved to Oslo.");
    await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "error", message: "provider down" }]));
    const before = Date.now();
    await wake(s, String((await intents(s))[0]!.revision));
    await settle(s);
    const { failure } = await status(s);
    expect(failure).toMatchObject({ reason: "model_failed", at: expect.any(Number), nextAt: expect.any(Number) });
    expect(failure!.at).toBeGreaterThanOrEqual(before);
    expect(failure!.nextAt).toBeGreaterThanOrEqual(before + DREAM_RETRY_MS[0]);
    expect(JSON.stringify(failure)).not.toMatch(/provider down|Oslo/);
    await dream(s, [add("Lives in Oslo", "moved to Oslo")]);
    await waitUntil(async () => (await status(s)).failure === null);
    expect(await status(s)).toEqual({ failure: null, refused: null });
    expect((await api(`/api/bots/${s.botId}/dream`, {})).status).toBe(405);
    expect((await api("/api/bots/missing/dream")).status).toBe(404);
  });

  it("S2 says that the daily limit paused it, and nothing after the switch was turned", async () => {
    const s = await setupBot("dream_s2");
    await say(s, "I moved to Oslo.");
    await s.hub.saveUsageSettings({ dailyLimit: { kind: "tokens", amount: 1 }, hardStop: true });
    await s.hub.recordUsage({ dayUtc: new Date().toISOString().slice(0, 10), botId: s.botId, connectionKind: "ai_gateway", modelId: "fake-model", inputTokens: 5 });
    try {
      await wake(s, String((await intents(s))[0]!.revision));
      await settle(s);
    } finally {
      await s.hub.saveUsageSettings({ dailyLimit: null, hardStop: false });
    }
    expect((await status(s)).failure).toMatchObject({ reason: "daily_limit", nextAt: expect.any(Number) });
    await s.hub.updateBot(s.botId, { autoMemory: false });
    await waitUntil(async () => (await status(s)).failure === null);
  });

  it("S3 counts what was left out by reason, from the bot and from the Hub", async () => {
    const s = await setupBot("dream_s3");
    await save(s, "Likes tea");
    await say(s, "I moved to Oslo and I like tea.");
    await dream(s, [
      add("Lives in Bergen", "moved to Bergen"),
      add("Lives in Turku", "moved to Turku"),
      add("Has 3 cats", "moved to Oslo"),
      add("Likes tea", "I like tea"),
      add("Lives in Oslo", "moved to Oslo"),
    ]);
    await settle(s);
    expect((await status(s)).refused).toEqual({
      at: expect.any(Number), reasons: { quote: 2, date: 1, duplicate: 1 },
    });
    expect(await texts(s)).toEqual(["Likes tea", "Lives in Oslo"]);
  });

  it("S4 reports a try that a restart cut off", async () => {
    const s = await setupBot("dream_s4");
    await say(s, "I moved to Oslo.");
    const at = Date.now() - HOUR;
    await inBot(s.raw, (_bot, state) => {
      const kv = state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one().v;
      state.storage.sql.exec("UPDATE bot_kv SET v = ? WHERE k = 'dream_state'", JSON.stringify({ ...JSON.parse(kv), tries: 1, triedLast: "x", triedAt: at }));
    });
    expect((await status(s)).failure).toMatchObject({ at, reason: "other" });
  });
});

describe("the commit", () => {
  const change = (memoryId: string, text: string): DreamOp => ({ op: "update", memoryId, kind: "fact", text, evidence: cite() });
  const drop = (memoryId: string): DreamOp => ({ op: "remove", memoryId, evidence: cite() });
  const fact = (text: string, at?: number): DreamOp => ({ op: "add", kind: "fact", text, evidence: cite(at) });

  it("C1 may change every memory of the bot, and raises the epoch once", async () => {
    const s = await setupBot("dream_c1");
    const saved = [];
    for (let i = 0; i < 8; i += 1) saved.push(await save(s, `Fact number ${i}`));
    const epoch = await s.hub.getMemoryEpoch(s.botId);
    const batch = await committed(s, [change(saved[0]!.id, "Changed zero"), drop(saved[1]!.id), drop(saved[2]!.id), fact("Brand new")]);
    expect(batch.changes.map((item) => item.action)).toEqual(["updated", "removed", "removed", "added"]);
    expect(batch.changes[0]).toMatchObject({ memory: { text: "Changed zero" }, previous: { text: "Fact number 0" } });
    expect(await texts(s)).toEqual(["Brand new", "Changed zero", ...[3, 4, 5, 6, 7].map((i) => `Fact number ${i}`)]);
    expect(await s.hub.getMemoryEpoch(s.botId)).toBe(epoch + 1);

    const small = await setupBot("dream_c1b");
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await save(small, `Small ${i}`)).id);
    const all = await committed(small, ids.map(drop));
    expect(await texts(small)).toEqual([]);
    expect(await undo(small, all.id)).toMatchObject({ kept: 0 });
    expect(await texts(small)).toEqual(["Small 0", "Small 1", "Small 2"]);
  });

  it("C2 never touches the owner's, shared or another bot's memories, and a memory change leaves the soul alone", async () => {
    const s = await setupBot("dream_c2");
    const other = await setupBot("dream_c2b");
    for (let i = 0; i < 20; i += 1) await save(s, `Padding ${"abcdefghijklmnopqrst"[i]}`);
    const owners = await save(s, "Owner wrote this", "owner");
    const shared = await s.hub.createMemory({ scope: "global", kind: "fact", text: "Shared dream fact", author: "bot" });
    const theirs = await save(other, "Other bot fact");
    const bot = await s.hub.getBot(s.botId);
    expect(await commit(s, [
      drop(owners.id), change(shared.id, "Changed"), drop(theirs.id), drop("mem_missing"), fact("shared dream  FACT."),
    ])).toEqual({ status: "empty", refused: { protected: 4, duplicate: 1 } });
    for (const id of [owners.id, shared.id, theirs.id]) expect((await s.hub.getMemory(id))!.deletedAt).toBeNull();
    expect(await s.hub.getBot(s.botId)).toEqual(bot);
    await s.hub.deleteMemory(shared.id);
  });

  it("C3 does nothing when memory changed meanwhile or automatic memory is off", async () => {
    const s = await setupBot("dream_c3");
    const kept = await save(s, "First fact");
    const base = (await s.hub.readDreamBase(s.botId))!;
    const send = () => s.hub.commitDream({
      botId: s.botId, version: base.version, fromMessage: "x", through: { at: 1, id: "m" },
      messageCount: 1, modelId: "fake-model", ops: [fact("Late fact")],
    });
    const added = await save(s, "Saved in chat meanwhile");
    expect(await send()).toEqual({ status: "stale" });
    await inHub((_hub, state) => void state.storage.sql.exec("DELETE FROM memories WHERE id = ?", added.id));
    expect((await s.hub.readDreamBase(s.botId))!.version).toBe(base.version);
    await s.hub.updateMemory(kept.id, { text: "First fact" });
    expect(await send()).toEqual({ status: "stale" });
    await s.hub.updateBot(s.botId, { autoMemory: false });
    expect(await s.hub.readDreamBase(s.botId)).toBeNull();
    expect(await send()).toEqual({ status: "off" });
    expect(await texts(s)).toEqual(["First fact"]);
  });

  it("C4 keeps forgotten things forgotten", async () => {
    const s = await setupBot("dream_c4");
    const { changes: [learned] } = await committed(s, [
      { ...fact("Lives in Oslo"), evidence: cite(1, { messageId: "source" }) },
    ]);
    expect((await s.hub.readDreamBase(s.botId))!.forgotten).toEqual({ messages: [], runs: [] });
    await s.hub.deleteMemory(learned!.memory!.id);
    expect((await s.hub.readDreamBase(s.botId))!.forgotten).toEqual({ messages: ["source"], runs: [] });
    // The same text is refused from any message; other words only from the message behind it.
    expect(await commit(s, [
      fact("lives in  oslo!"), { ...fact("Home is Oslo"), evidence: cite(1, { messageId: "source" }) },
      { ...fact("Is a Norwegian resident"), evidence: [...cite(), ...cite(1, { messageId: "source" })] },
      { ...fact("Has no source"), evidence: [] },
    ])).toEqual({ status: "empty", refused: { forgotten: 3, quote: 1 } });
    // Another old message is still good.
    expect((await commit(s, [fact("Likes tea", 1)])).status).toBe("committed");
    // A forget between reading and saving counts as well.
    const base = (await s.hub.readDreamBase(s.botId))!;
    const shared = await s.hub.createMemory({ scope: "global", kind: "fact", text: "Shared to forget", author: "bot" });
    await s.hub.deleteMemory(shared.id);
    expect((await s.hub.readDreamBase(s.botId))!.version).not.toBe(base.version);
  });

  it("C7 finds the messages and chats behind a forgotten memory, also through a replaced one", async () => {
    const s = await setupBot("dream_c7");
    const call = (runId: string, text: string, replaces?: string) =>
      s.hub.applyMemorySave({
        callId: `call_${runId}`, runId, botId: s.botId, sessionId: s.ids.main!, scope: "bot", kind: "fact", text,
        ...(replaces ? { replaces } : {}),
      });
    const sources = async () => (await s.hub.readDreamBase(s.botId))!.forgotten;
    const { memory: first } = await call("run_first", "Lives in Oslo");
    const { memory: second } = await call("run_second", "Lives in the old town of Oslo", first.id);
    const { memory: other } = await call("run_other", "Likes tea");
    // Replacing is not forgetting.
    expect(await sources()).toEqual({ messages: [], runs: [] });
    await s.hub.applyMemoryForget({ callId: "call_f", runId: "run_forget", botId: s.botId, sessionId: s.ids.main!, id: second.id });
    const { messages, runs } = await sources();
    expect(messages).toEqual([]);
    expect(runs.toSorted()).toEqual(["run_first", "run_forget", "run_second"]);
    // Bringing it back makes its words readable again.
    await s.hub.restoreMemory(second.id);
    expect(await sources()).toEqual({ messages: [], runs: [] });
    expect((await s.hub.getMemory(other.id))!.deletedAt).toBeNull();
  });

  it("C5 leaves out a refused change alone, and keeps the old memory", async () => {
    const s = await setupBot("dream_c5");
    const saved = [];
    for (let i = 0; i < 8; i += 1) saved.push(await save(s, `Fact number ${i}`));
    const batch = await committed(s, [
      change(saved[0]!.id, "Fact number 3"), change(saved[1]!.id, "The password is hunter2secret"), change(saved[2]!.id, "Good change"),
    ]);
    expect(batch.changes).toHaveLength(1);
    expect(await texts(s)).toEqual(["Fact number 0", "Fact number 1", ...[3, 4, 5, 6, 7].map((i) => `Fact number ${i}`), "Good change"]);
  });

  it("C6 commits one message range once, and all or nothing", async () => {
    const s = await setupBot("dream_c6");
    const first = await commit(s, [fact("Once only")], "same");
    const again = await commit(s, [fact("Something else")], "same");
    expect(again).toEqual(first);
    expect(await texts(s)).toEqual(["Once only"]);
    await inHub((_hub, state) => void state.storage.sql.exec(
      "CREATE TRIGGER dream_fail BEFORE INSERT ON memory_batches BEGIN SELECT RAISE(ABORT, 'disk'); END",
    ));
    try {
      await inHub((hub) => {
        expect(() => hub.store.commitDream({
          botId: s.botId, version: hub.store.readDreamBase(s.botId)!.version, fromMessage: "next",
          through: { at: 1, id: "m" }, messageCount: 1, modelId: "fake-model", ops: [fact("Half done")],
        })).toThrow();
      });
    } finally {
      await inHub((_hub, state) => void state.storage.sql.exec("DROP TRIGGER dream_fail"));
    }
    expect(await texts(s)).toEqual(["Once only"]);
    expect(await hubRows("SELECT seq FROM memory_batch_ops WHERE batch_id NOT IN (SELECT id FROM memory_batches)")).toEqual([]);
  });
});

describe("undo", () => {
  async function dreamed(name: string) {
    const s = await setupBot(name);
    const saved = [];
    for (let i = 0; i < 8; i += 1) saved.push(await save(s, `Fact number ${i}`));
    const batch = await committed(s, [
      { op: "update", memoryId: saved[0]!.id, kind: "fact", text: "Changed zero", evidence: cite() },
      { op: "remove", memoryId: saved[1]!.id, evidence: cite() },
      { op: "add", kind: "fact", text: "Brand new", evidence: cite() },
    ]);
    return { s, saved, batch, all: saved.map((item) => item.text).sort() };
  }

  it("U1 puts everything back at once, and the bot can not save the same again", async () => {
    const { s, batch, all } = await dreamed("dream_u1");
    const epoch = await s.hub.getMemoryEpoch(s.botId);
    const result = await undo(s, batch.id);
    expect(result).toMatchObject({ kept: 0, batch: { id: batch.id, undoneAt: expect.any(Number) } });
    expect(await texts(s)).toEqual(all);
    expect(await s.hub.getMemoryEpoch(s.botId)).toBe(epoch + 1);
    expect(await undo(s, batch.id)).toEqual(result);
    expect(await s.hub.getMemoryEpoch(s.botId)).toBe(epoch + 1);
    const later = Date.now() + HOUR;
    expect(await commit(s, [
      { op: "add", kind: "fact", text: "brand new.", evidence: cite(later) },
      { op: "add", kind: "fact", text: "Changed zero", evidence: cite(later) },
    ])).toEqual({ status: "empty", refused: { forgotten: 2 } });
  });

  it("U2 leaves alone what changed again after the dream", async () => {
    const { s, saved, batch } = await dreamed("dream_u2");
    const [updated, , added] = batch.changes;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.hub.updateMemory(updated!.memory!.id, { text: "Owner fixed zero" });
    await s.hub.deleteMemory(added!.memory!.id);
    await s.hub.restoreMemory(saved[1]!.id);
    await s.hub.applyMemorySave({
      callId: "c", runId: "r", botId: s.botId, sessionId: s.ids.main!, scope: "bot", kind: "fact",
      text: "Replaced in chat", replaces: saved[1]!.id,
    });
    expect((await undo(s, batch.id)).kept).toBe(3);
    expect(await texts(s)).toEqual([...[2, 3, 4, 5, 6, 7].map((i) => `Fact number ${i}`), "Owner fixed zero", "Replaced in chat"]);
  });

  it("U3 does not bring back what was forgotten or saved again since", async () => {
    const { s, batch } = await dreamed("dream_u3");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await save(s, "Fact number 1", "owner");
    await s.hub.deleteMemory(again.id);
    await save(s, "Fact number 0", "owner");
    expect((await undo(s, batch.id)).kept).toBe(2);
    expect(await texts(s)).toEqual(["Changed zero", ...[0, 2, 3, 4, 5, 6, 7].map((i) => `Fact number ${i}`)].sort());
  });

  it("U4 answers only for this bot's batches, and only to POST", async () => {
    const { s, batch } = await dreamed("dream_u4");
    const other = await setupBot("dream_u4b");
    expect((await api(`/api/bots/${other.botId}/memory-batches/${batch.id}/undo`, {})).status).toBe(404);
    expect((await api(`/api/bots/${s.botId}/memory-batches/${batch.id}/undo`)).status).toBe(405);
    expect((await api(`/api/bots/${s.botId}/memory-batches`, {})).status).toBe(405);
    expect((await api(`/api/bots/missing/memory-batches`)).status).toBe(404);
    expect(await batches(other)).toEqual([]);
    expect((await batches(s))[0]!.undoneAt).toBeNull();
    expect(JSON.stringify(await batches(s))).not.toMatch(/through|"at"|undoKept/);
  });

  it("U5 lasts as long as the old text, and goes with the bot", async () => {
    const { s, batch } = await dreamed("dream_u5");
    await s.hub.purgeDeletedMemories(Date.now() - MEMORY_RETENTION_MS);
    expect(await batches(s)).toHaveLength(1);
    await inHub((_hub, state) => void state.storage.sql.exec("UPDATE memory_batches SET created_at = 1 WHERE id = ?", batch.id));
    await s.hub.purgeDeletedMemories(2);
    expect(await batches(s)).toEqual([]);
    expect(await hubRows("SELECT seq FROM memory_batch_ops WHERE batch_id = ?", batch.id)).toEqual([]);

    const { s: gone, batch: last } = await dreamed("dream_u5b");
    await say(gone, "I moved to Oslo.");
    await gone.hub.deleteBot(gone.botId);
    expect(await intents(gone)).toEqual([]);
    expect(await hubRows("SELECT id FROM memory_batches WHERE bot_id = ?", gone.botId)).toEqual([]);
    expect(await hubRows("SELECT seq FROM memory_batch_ops WHERE batch_id = ?", last.id)).toEqual([]);
  });
});
