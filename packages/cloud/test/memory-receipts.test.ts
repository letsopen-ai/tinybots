import { evictDurableObject } from "cloudflare:test";
import {
  memoryBatchText,
  type ApiHistory,
  type ApiLearnedPage,
  type ApiMemoryBatch,
  type ApiMemoryBatchUndo,
} from "@tinybots/protocol";
import { describe, expect, it } from "vitest";
import { pendingDream, type DreamEvidence, type DreamOp } from "../src/memory/dream";
import { api, get, inBot, setupBot, waitUntil, type Setup } from "./deck-helpers";

type Owned = { source?: string | null; role?: string; own?: string[] };

/** Puts a message in a chat, as the bot stored it. */
const put = (s: Setup, id: string, text: string, session = "main", extra: Owned = {}) =>
  inBot(s.raw, (_bot, state) => {
    state.storage.sql.exec(
      `INSERT INTO bot_messages (id, session_id, role, text, source_kind, own_words_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, s.ids[session]!, extra.role ?? "user", text,
      extra.source === undefined ? "owner_chat" : extra.source,
      extra.own ? JSON.stringify(extra.own) : null, Date.now(),
    );
  });

const cite = (s: Setup, messageId: string, start: number, end: number, session = "main"): DreamEvidence => ({
  sessionId: s.ids[session]!, messageId, start, end, at: Date.now(),
});

const save = (s: Setup, text: string) =>
  s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text, author: "bot", authorBotId: s.botId } as never);

/** A dream changes at most a quarter of the memories, so eight allow two. */
const saveEight = async (s: Setup) => {
  const all = [];
  for (let i = 0; i < 8; i += 1) all.push(await save(s, `Fact number ${i}`));
  return all;
};

const add = (text: string, ...evidence: DreamEvidence[]): DreamOp => ({ op: "add", kind: "fact", text, evidence });

/** Commits on the Hub only. The bot has not heard of it, as after a lost answer. */
async function commit(s: Setup, ops: DreamOp[], through = "last") {
  const cursor = await inBot(s.raw, (_bot, state) =>
    (JSON.parse(state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one().v) as {
      cursor: { id: string };
    }).cursor.id,
  );
  const result = await s.hub.commitDream({
    botId: s.botId, version: (await s.hub.readDreamBase(s.botId))!.version, fromMessage: cursor,
    through: { at: Date.now(), id: through }, messageCount: 1, modelId: "fake-model", ops,
  });
  if (result.status !== "committed") throw new Error(result.status);
  return result.batch;
}

const lines = async (s: Setup, session = "main") =>
  (await get<ApiHistory>(`/api/bots/${s.botId}/sessions/${s.ids[session]}/messages`)).memoryBatches;
const tidied = async (s: Setup) =>
  (await s.events()).filter((event) => event.type === "memory.tidied");
const read = async (s: Setup, id: string) =>
  (await get<{ batch: ApiMemoryBatch }>(`/api/bots/${s.botId}/memory-batches/${id}`)).batch;
const learned = async (s: Setup, query = "") =>
  get<ApiLearnedPage>(`/api/bots/${s.botId}/learned${query}`);
const undo = async (s: Setup, id: string) => {
  const response = await api(`/api/bots/${s.botId}/memory-batches/${id}/undo`, {});
  expect(response.status).toBe(200);
  return (await response.json()) as ApiMemoryBatchUndo;
};

const waiting = (s: Setup) =>
  inBot(s.raw, (_bot, state) => {
    const row = state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one();
    return pendingDream(state.storage.sql, s.botId, JSON.parse(row.v));
  });

/** The bot hears about a waiting message and dreams with this answer. */
async function dream(s: Setup, changes: unknown[]): Promise<void> {
  await inBot(s.raw, (bot) =>
    bot.scriptTurns([{ kind: "text", text: JSON.stringify({ changes }) }]),
  );
  const { revision } = (await waiting(s))!;
  await inBot(s.raw, (bot) =>
    bot.runDueIntent({ botId: s.botId, kind: "memory.dream", subjectId: s.botId, revision }),
  );
  await waitUntil(async () => (await waiting(s)) === null);
}

describe("the line in a chat", () => {
  it("B1 shows a dream once in each chat it came from, without any memory text", async () => {
    const s = await setupBot("tidy_b1", ["main", "second", "other"]);
    await put(s, "m_a", "I moved to Oslo.");
    await put(s, "m_b", "I sold the car.", "second");
    await put(s, "m_c", "Hello there.", "other");
    expect(await lines(s)).toEqual([]);
    await dream(s, [
      { op: "add", kind: "fact", text: "Lives in Oslo", evidence: [{ message: "m1", quote: "moved to Oslo" }] },
      { op: "add", kind: "fact", text: "Has no car", evidence: [{ message: "m2", quote: "sold the car" }] },
    ]);
    const [event, ...more] = await tidied(s);
    expect(more).toEqual([]);
    expect(event).toMatchObject({ action: "applied", text: "2 added" });
    expect((event as { sessionIds: string[] }).sessionIds.sort()).toEqual([s.ids.main, s.ids.second].sort());
    expect(JSON.stringify(event)).not.toMatch(/Oslo|car/);
    const line = { batchId: (event as { batchId: string }).batchId, text: "2 added", undone: false, at: event!.at };
    expect(await lines(s)).toEqual([line]);
    expect(await lines(s, "second")).toEqual([line]);
    expect(await lines(s, "other")).toEqual([]);
  });

  it("B2 says nothing when a dream changed nothing", async () => {
    const s = await setupBot("tidy_b2");
    await put(s, "m_a", "Good morning.");
    await dream(s, []);
    expect(await tidied(s)).toEqual([]);
  });

  it("B3 still tells the chat when the Hub's answer was lost", async () => {
    const s = await setupBot("tidy_b3");
    await put(s, "m_a", "I moved to Oslo.");
    const batch = await commit(s, [add("Lives in Oslo", cite(s, "m_a", 2, 15))], "m_a");
    expect(await lines(s)).toEqual([]);
    await dream(s, []);
    expect(await lines(s)).toMatchObject([{ batchId: batch.id, text: "1 added", undone: false }]);
  });

  it("B4 marks an undone batch once, also when the chat never heard of it", async () => {
    const s = await setupBot("tidy_b4");
    await put(s, "m_a", "I moved to Oslo.");
    const batch = await commit(s, [add("Lives in Oslo", cite(s, "m_a", 2, 15))], "m_a");
    await undo(s, batch.id);
    await undo(s, batch.id);
    expect((await tidied(s)).map((event) => (event as { action: string }).action)).toEqual(["applied", "undone"]);
    await dream(s, []);
    expect(await tidied(s)).toHaveLength(2);
    await evictDurableObject(s.raw);
    expect(await lines(s)).toMatchObject([{ batchId: batch.id, undone: true }]);
  });

  it("B5 counts each kind and leaves out the ones that are not there", () => {
    const changes = (["removed", "added", "added", "updated"] as const).map((action) => ({ action }));
    expect(memoryBatchText(changes)).toBe("2 added, 1 updated, 1 removed");
    expect(memoryBatchText(changes.slice(0, 1))).toBe("1 removed");
  });
});

describe("reading one batch", () => {
  it("Q1 gives the owner's exact words, and null where the message is gone", async () => {
    const s = await setupBot("tidy_q1");
    await put(s, "m_a", "  I moved to Oslo.");
    await put(s, "m_f", "Seat: label, by the aisle", "main", { source: "owner_form_value", own: ["by the aisle"] });
    const [old] = await saveEight(s);
    const batch = await commit(s, [
      { op: "update", memoryId: old!.id, kind: "fact", text: "Lives in Oslo", evidence: [cite(s, "m_a", 2, 15)] },
      add("Wants an aisle seat", cite(s, "m_f", 3, 12), cite(s, "m_gone", 0, 4)),
    ]);
    const { changes } = await read(s, batch.id);
    expect(changes.map((change) => [change.action, change.previous?.text, change.memory?.text, change.current])).toEqual([
      ["updated", "Fact number 0", "Lives in Oslo", true],
      ["added", undefined, "Wants an aisle seat", true],
    ]);
    expect(changes.flatMap((change) => change.evidence).map((item) => item.quote)).toEqual([
      "moved to Oslo", "the aisle", null,
    ]);
    // The list stays light: it holds positions, not words.
    const list = await get(`/api/bots/${s.botId}/memory-batches`);
    expect(JSON.stringify(list)).not.toContain("quote");
  });

  it("Q2 never quotes a message the owner did not write, or another bot's", async () => {
    const s = await setupBot("tidy_q2");
    await put(s, "m_reply", "Words of the bot", "main", { role: "assistant", source: null });
    await put(s, "m_odd", "Words of the bot", "main", { role: "assistant" });
    await put(s, "m_brief", "Words of a brief", "main", { source: "work_brief" });
    await put(s, "m_old", "Words from before", "main", { source: null });
    await put(s, "m_mine", "Words of the owner");
    const cited = ["m_reply", "m_odd", "m_brief", "m_old", "m_mine"].map((id) => cite(s, id, 0, 5));
    const quotes = (botId: string) => inBot(s.raw, (bot) => bot.ownerQuotes(botId, cited));
    expect(await quotes(s.botId)).toEqual([null, null, null, null, "Words"]);
    expect(await quotes("bot_other")).toEqual([null, null, null, null, null]);
  });

  it("Q3 says which changes still stand", async () => {
    const s = await setupBot("tidy_q3");
    const [first, second] = await saveEight(s);
    const e = cite(s, "m", 0, 1);
    const batch = await commit(s, [
      { op: "update", memoryId: first!.id, kind: "fact", text: "Changed zero", evidence: [e] },
      add("Brand new", e),
      { op: "remove", memoryId: second!.id, evidence: [e] },
    ]);
    const current = async () => (await read(s, batch.id)).changes.map((change) => change.current);
    expect(await current()).toEqual([true, true, true]);
    // The owner writes the old text again, so Undo has nothing to put back there.
    await s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text: "Fact number 0", author: "owner" } as never);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.hub.updateMemory(batch.changes[1]!.memory!.id, { text: "Owner fixed this" });
    expect(await current()).toEqual([true, false, true]);
    await s.hub.restoreMemory(second!.id);
    expect(await current()).toEqual([true, false, false]);
    expect((await undo(s, batch.id)).kept).toBe(3);
    expect(await current()).toEqual([false, false, false]);
  });

  it("Q4 answers only for this bot's batches, and only to GET", async () => {
    const s = await setupBot("tidy_q4");
    const other = await setupBot("tidy_q4b");
    const batch = await commit(s, [add("Lives in Oslo", cite(s, "m", 0, 1))]);
    expect((await api(`/api/bots/${other.botId}/memory-batches/${batch.id}`)).status).toBe(404);
    expect((await api(`/api/bots/${s.botId}/memory-batches/none`)).status).toBe(404);
    expect((await api(`/api/bots/${s.botId}/memory-batches/${batch.id}`, {})).status).toBe(405);
  });
});

describe("Learned", () => {
  it("L1 lists a batch in place of the memories it added, until it is undone", async () => {
    const s = await setupBot("tidy_l1");
    const own = await save(s, "Saved in a chat");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const e = cite(s, "m", 0, 1);
    const batch = await commit(s, [add("Fact one", e), add("Fact two", e)]);
    expect((await learned(s)).items).toEqual([
      { type: "batch", id: batch.id, botId: s.botId, text: "2 added", at: batch.createdAt, sessionId: null, sessionTitle: null },
      expect.objectContaining({ type: "memory", id: own.id }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const kept = batch.changes[0]!.memory!;
    await s.hub.updateMemory(kept.id, { text: "Owner fixed one" });
    await undo(s, batch.id);
    expect((await learned(s)).items.map((item) => [item.type, item.text])).toEqual([
      ["memory", "Owner fixed one"],
      ["memory", "Saved in a chat"],
    ]);
  });

  it("L2 pages through batches and memories without a gap or a repeat", async () => {
    const s = await setupBot("tidy_l2");
    const wanted: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      wanted.unshift((await save(s, `Saved ${i}`)).id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      wanted.unshift((await commit(s, [add(`Dreamed ${i}`, cite(s, "m", 0, 1))], `t${i}`)).id);
      // The next commit starts where this one ended.
      await inBot(s.raw, (_bot, state) => {
        state.storage.sql.exec("UPDATE bot_kv SET v = json_set(v, '$.cursor.id', ?) WHERE k = 'dream_state'", `t${i}`);
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const other = await setupBot("tidy_l2b");
    await commit(other, [add("Elsewhere", cite(other, "m", 0, 1))]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ApiLearnedPage = await learned(s, `?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(wanted);
  });
});
