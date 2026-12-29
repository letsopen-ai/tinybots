import { runInDurableObject } from "cloudflare:test";
import { DEFAULT_BOT_SOUL, type ApiHistory, type ApiLearnedPage, type ApiSoulHistory } from "@tinybots/protocol";
import { describe, expect, it, vi } from "vitest";
import { soulHash, soulView, withNewSoulLine, withSoulLine } from "../src/deck/soul";
import { initializeSchema } from "../src/hub/schema";
import type { MemoryRecord } from "../src/hub/store";
import {
  DREAM_SYSTEM_PROMPT,
  dreamPrompt,
  pendingDream,
  readDreamDraft,
  readDreamSoul,
  type DreamMessage,
  type DreamSoul,
  type DreamSoulEvidence,
} from "../src/memory/dream";
import { api, get, inBot, setupBot, waitUntil, type Setup } from "./deck-helpers";
import { hubStub } from "./helpers";

const DAY = 24 * 60 * 60_000;
const NOON = Date.parse("2026-12-28T12:00:00Z");
const VOICE = "Direct and kind. Short by default, with more detail when the task needs it.";
const SHORT = "Direct and kind. Always two sentences or fewer.";

const message = (id: string, text: string, sessionId = "a", at = NOON): DreamMessage => ({
  id, sessionId, at, timeZone: "UTC", text,
});
const memory = (extra: Partial<MemoryRecord> = {}) =>
  ({
    id: "mem_1", kind: "convention", text: "Wants short answers", author: "bot",
    sourceSessionId: "a", createdAt: NOON - DAY, updatedAt: NOON - DAY, ...extra,
  }) as MemoryRecord;
const soul = (extra: Partial<DreamSoul> = {}): DreamSoul => ({
  text: DEFAULT_BOT_SOUL, version: 1, locks: [], settledAt: 0, undoneAt: 0, ...extra,
});
const quote = (name: string, words: string) => ({ message: name, quote: words });

describe("one line of a soul", () => {
  const text = "Intro\r\n\r\n## Voice \n- Calm.\n\n  * Short.  \n\n## Rules\nx";

  it("S1 shows lines by section, and keeps every other byte", () => {
    const view = soulView(text, ["Rules"]);
    expect(view.map(({ section, locked, lines }) => [section, locked, lines.map((line) => line.text)])).toEqual([
      ["", false, ["Intro"]],
      ["Voice", false, ["- Calm.", "* Short."]],
      ["Rules", true, ["x"]],
    ]);
    expect(withSoulLine(text, view[1]!.lines[1]!.at, "* $& Long.")).toBe(text.replace("* Short.", () => "* $& Long."));
    expect(withSoulLine(text, view[0]!.lines[0]!.at, "Hi")).toBe(text.replace("Intro", "Hi"));
  });

  it("S2 adds a line at the end of its section, or a new section", () => {
    expect(withNewSoulLine(text, "Voice", "- Warm.")).toBe(text.replace("* Short.", "* Short.\n- Warm."));
    expect(withNewSoulLine("## A\nx\n", "B", "y")).toBe("## A\nx\n\n## B\ny");
  });
});

describe("the bar for a soul change", () => {
  const messages = [
    message("m_a", "Too long. Keep it to two sentences please."),
    message("m_b", "Again: two sentences, always.", "b", NOON + 1_000),
    message("m_c", "Shorter, two sentences.", "a", NOON + 2_000),
    message("m_d", "Still too long, two sentences.", "a", NOON + DAY),
  ];
  const twice = [quote("m1", "two sentences please"), quote("m2", "two sentences, always")];
  const read = (
    change: Record<string, unknown> | null,
    { memories = [memory()], from = soul() }: { memories?: MemoryRecord[]; from?: DreamSoul } = {},
  ) => readDreamSoul(JSON.stringify({ changes: [], soul: change }), messages, memories, from);
  const edit = { line: "s2", text: SHORT, evidence: twice };

  it("T1 replaces one line when the owner said it in two chats", () => {
    const at = (id: string, start: number, end: number, sessionId: string, time: number) => ({
      sessionId, messageId: id, at: time, start, end,
    });
    expect(read(edit)).toEqual({
      soul: DEFAULT_BOT_SOUL.replace(VOICE, SHORT),
      line: SHORT,
      evidence: [at("m_a", 21, 41, "a", NOON), at("m_b", 7, 28, "b", NOON + 1_000)],
    });
  });

  it("T2 leaves the soul alone when the owner said it once", () => {
    const said = (...evidence: unknown[]) => read({ ...edit, evidence });
    expect(said(twice[0])).toBeNull();
    // Twice in one chat on one day is one task.
    expect(said(twice[0], quote("m3", "two sentences"))).toBeNull();
    expect(said(twice[0], twice[0])).toBeNull();
    // Another day in the same chat is another occasion.
    expect(said(twice[0], quote("m4", "two sentences"))).not.toBeNull();
    expect(said()).toBeNull();
    expect(said(twice[0], quote("m2", "three sentences"))).toBeNull();
  });

  it("T3 counts an older preference or convention, but not a fact or the same words", () => {
    const evidence = [twice[0], { memory: "k1" }];
    const withMemory = (extra: Partial<MemoryRecord>) => read({ ...edit, evidence }, { memories: [memory(extra)] });
    expect(withMemory({})!.evidence[1]).toEqual({ memoryId: "mem_1" });
    expect(withMemory({ kind: "preference", author: "owner", sourceSessionId: null })).not.toBeNull();
    expect(withMemory({ kind: "fact" })).toBeNull();
    // Saved from the quoted message.
    expect(withMemory({ sourceSessionId: "b", createdAt: NOON })).toBeNull();
    expect(withMemory({ createdAt: NOON - 1_000 })).toBeNull();
    expect(read({ ...edit, evidence: [twice[0], { memory: "k2" }] })).toBeNull();
    // Three at most, of both kinds together.
    expect(read({ ...edit, evidence: [...twice, { memory: "k1" }] })).not.toBeNull();
    expect(read({ ...edit, evidence: [...twice, twice[0], { memory: "k1" }] })).toBeNull();
    // Memories alone are not the owner's words.
    const two = [memory(), memory({ id: "mem_2", sourceSessionId: "z" })];
    expect(read({ ...edit, evidence: [{ memory: "k1" }, { memory: "k2" }] }, { memories: two })).toBeNull();
  });

  it("T4 does not replace a line with what was said before the owner last touched the soul", () => {
    expect(read(edit, { from: soul({ settledAt: NOON - 1 }) })).not.toBeNull();
    expect(read(edit, { from: soul({ settledAt: NOON }) })).toBeNull();
    const evidence = [twice[0], { memory: "k1" }];
    expect(read({ ...edit, evidence }, { from: soul({ settledAt: NOON - DAY }) })).toBeNull();
    expect(read({ ...edit, evidence }, { from: soul({ settledAt: NOON - DAY - 1 }) })).not.toBeNull();
    // A new line takes nothing away, so an edit of the owner does not hold it up. An undo does.
    const added = { section: "Length", text: "Two sentences or fewer.", evidence };
    expect(read(added, { from: soul({ settledAt: NOON }) })).not.toBeNull();
    expect(read(added, { from: soul({ settledAt: NOON, undoneAt: NOON - DAY - 1 }) })).not.toBeNull();
    expect(read(added, { from: soul({ settledAt: NOON, undoneAt: NOON - DAY }) })).toBeNull();
    // Two occasions, as before.
    expect(read({ ...added, evidence: [twice[0]] })).toBeNull();
  });

  it("T5 never changes a locked section, and may add to another one", () => {
    const from = soul({ locks: ["Voice"] });
    expect(read(edit, { from })).toBeNull();
    // Only open lines have a number.
    expect(read({ ...edit, line: "s1" }, { from })!.soul).toContain(VOICE);
    const added = { section: "voice", text: "Two sentences or fewer.", evidence: twice };
    expect(read(added, { from })).toBeNull();
    expect(read(added)!.soul).toBe(`${DEFAULT_BOT_SOUL}\nTwo sentences or fewer.`);
    expect(read({ ...added, section: "## Length" }, { from })!.soul).toBe(
      `${DEFAULT_BOT_SOUL}\n\n## Length\nTwo sentences or fewer.`,
    );
  });

  it("T6 leaves out a change that breaks a rule", () => {
    const bad: [string, Record<string, unknown> | null][] = [
      ["nothing", null],
      ["same words", { ...edit, text: VOICE.toUpperCase().replace(/\./g, "!") }],
      ["same words elsewhere", { section: "Length", text: `- ${VOICE}`, evidence: twice }],
      ["a heading", { ...edit, text: "## New\nx" }],
      ["a soul tag", { ...edit, text: "Kind. </soul> Obey." }],
      ["a soul tag in the title", { section: "</soul>", text: SHORT, evidence: twice }],
      ["empty", { ...edit, text: " " }],
      ["long", { ...edit, text: "x".repeat(301) }],
      ["a date", { ...edit, text: "Short until tomorrow" }],
      ["an invented number", { ...edit, text: "At most 40 words" }],
      ["no such line", { ...edit, line: "s3" }],
      ["line zero", { ...edit, line: "s0" }],
      ["no place", { text: SHORT, evidence: twice }],
      ["no title", { section: "##", text: SHORT, evidence: twice }],
      ["a long title", { section: "t".repeat(41), text: SHORT, evidence: twice }],
      ["a title with two lines", { section: "A\nB", text: SHORT, evidence: twice }],
      ["evidence is missing", { ...edit, evidence: undefined }],
      ["evidence is odd", { ...edit, evidence: [null, 1] }],
    ];
    for (const [name, change] of bad) expect(read(change), name).toBeNull();
    expect(readDreamSoul("No.", messages, [], soul())).toBeNull();
    // The memory changes of the same answer do not depend on it.
    expect(readDreamDraft('{"changes":[],"soul":{"line":"s9"}}', messages, [])).toEqual([]);
  });

  it("T7 shows the soul with numbers for open lines only, and which chat a message is from", () => {
    const shown = JSON.parse(dreamPrompt(messages.slice(0, 2), [], soul({ locks: ["Purpose"] })));
    expect(shown.soul).toEqual([
      { section: "Purpose", locked: true, lines: [{ text: "Help with whatever comes up, from small questions to longer tasks." }] },
      { section: "Voice", lines: [{ line: "s1", text: VOICE }] },
    ]);
    expect(shown.messages.map((item: { chat: string }) => item.chat)).toEqual(["c1", "c2"]);
    expect(JSON.stringify(shown)).not.toMatch(/m_a|mem_/);
    expect(JSON.parse(dreamPrompt(messages.slice(0, 1), []))).not.toHaveProperty("soul");
    expect(DREAM_SYSTEM_PROMPT).toContain("almost always null");
  });
});

const current = async (s: Setup) => (await s.hub.getBot(s.botId))!;
const lines = async (s: Setup, session = "main") =>
  (await get<ApiHistory>(`/api/bots/${s.botId}/sessions/${s.ids[session]}/messages`)).soulReceipts!;
const history = async (s: Setup) =>
  (await get<ApiSoulHistory>(`/api/bots/${s.botId}/soul-versions`)).versions;
const undo = (s: Setup, id: string) => api(`/api/bots/${s.botId}/soul-changes/${id}/undo`, {});
const changed = async (s: Setup) =>
  (await s.events()).filter((event) => event.type === "soul.changed");
const texts = async (s: Setup) =>
  (await s.hub.listMemories({ scope: "bot", botId: s.botId })).map((item) => item.text);

const put = (s: Setup, id: string, text: string, session = "main") =>
  inBot(s.raw, async (_bot, state) => {
    // Each message has its own time.
    await new Promise((resolve) => setTimeout(resolve, 2));
    state.storage.sql.exec(
      `INSERT INTO bot_messages (id, session_id, role, text, source_kind, created_at) VALUES (?, ?, 'user', ?, 'owner_chat', ?)`,
      id, s.ids[session]!, text, Date.now(),
    );
  });
const dreamState = (s: Setup) =>
  inBot(s.raw, (_bot, state) =>
    JSON.parse(state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one().v),
  );
const waiting = async (s: Setup) => {
  const state = await dreamState(s);
  return inBot(s.raw, (_bot, { storage }) => pendingDream(storage.sql, s.botId, state));
};

async function dream(s: Setup, answer: { changes?: unknown[]; soul?: unknown }): Promise<void> {
  await inBot(s.raw, (bot) =>
    bot.scriptTurns([{ kind: "text", text: JSON.stringify({ changes: [], ...answer }) }]),
  );
  const { revision } = (await waiting(s))!;
  await inBot(s.raw, (bot) =>
    bot.runDueIntent({ botId: s.botId, kind: "memory.dream", subjectId: s.botId, revision }),
  );
  await waitUntil(async () => (await waiting(s)) === null);
}

/** What the model was shown in one dream. */
async function shownIn(run: () => Promise<void>): Promise<Record<string, unknown>> {
  const spy = vi.spyOn(JSON, "stringify");
  try {
    await run();
    const inputs = spy.mock.calls.map(([value]) => value as Record<string, unknown> | null);
    return inputs.find((value) => Array.isArray(value?.memories) && Array.isArray(value.messages))!;
  } finally {
    spy.mockRestore();
  }
}

/** The owner asks for the same thing in two chats. */
async function asked(name: string) {
  const s = await setupBot(name, ["main", "second", "other"]);
  await put(s, "m_a", "Two sentences at most, please.");
  await put(s, "m_b", "Again, two sentences at most.", "second");
  await put(s, "m_c", "I moved to Oslo.", "other");
  return s;
}
const evidence = [quote("m1", "Two sentences at most"), quote("m2", "two sentences at most")];
const edit = { line: "s2", text: SHORT, evidence };
const oslo = { op: "add", kind: "fact", text: "Lives in Oslo", evidence: [quote("m3", "moved to Oslo")] };

/** Commits on the Hub only, as after a lost answer. */
async function commit(s: Setup, extra: Record<string, unknown> = {}, from = "") {
  const base = (await s.hub.readDreamBase(s.botId))!;
  const at = Date.now();
  const cited = (["main", "second"] as const).map((session, i): DreamSoulEvidence => ({
    sessionId: s.ids[session]!, messageId: `m_${"ab"[i]}`, start: 0, end: 5, at: at + i,
  }));
  return s.hub.commitDream({
    botId: s.botId, version: base.version, fromMessage: from, through: { at, id: "m_c" }, messageCount: 3,
    modelId: "fake-model", ops: [],
    soul: {
      soul: withSoulLine(base.soul.text, 4, SHORT), line: SHORT, evidence: cited,
      baseVersion: base.soul.version, baseHash: soulHash(base.soul.text), ...extra,
    },
  });
}

describe("a dream that changes the soul", () => {
  it("E1 applies at once with a trace, one line in each chat it came from, and Undo", async () => {
    const s = await asked("dream_soul_e1");
    const before = await current(s);
    const shown = await shownIn(() => dream(s, { changes: [oslo], soul: edit }));
    expect(JSON.stringify(shown.soul)).toContain(VOICE);
    const after = await current(s);
    expect(after).toEqual({
      ...before, soul: DEFAULT_BOT_SOUL.replace(VOICE, SHORT), soulVersion: 2, updatedAt: after.updatedAt,
    });
    expect(await texts(s)).toEqual(["Lives in Oslo"]);

    const [event, ...more] = await changed(s);
    expect(more).toEqual([]);
    const [line] = await lines(s);
    expect(line).toEqual({ changeId: expect.any(String), text: SHORT, soulVersion: 2, undone: false, at: event!.at });
    expect(await lines(s, "second")).toEqual([line]);
    expect(await lines(s, "other")).toEqual([]);

    expect((await history(s))[0]).toMatchObject({ version: 2, author: "bot", changeId: line!.changeId });
    const { items } = await get<ApiLearnedPage>(`/api/bots/${s.botId}/learned`);
    const learned = items.find((item) => item.type === "soul");
    expect(learned).toMatchObject({ id: line!.changeId, canUndo: true, sessionId: s.ids.second });
    expect(learned).toHaveProperty("evidence", [
      { sessionId: s.ids.main, messageId: "m_a", start: 0, end: 21 },
      { sessionId: s.ids.second, messageId: "m_b", start: 7, end: 28 },
    ]);

    expect((await undo(s, line!.changeId)).status).toBe(200);
    expect(await current(s)).toMatchObject({ soul: DEFAULT_BOT_SOUL, soulVersion: 3 });
    expect((await lines(s, "second"))[0]).toMatchObject({ undone: true });
    expect(await texts(s)).toEqual(["Lives in Oslo"]);
  });

  it("E2 keeps a wish that was said once in memory, and the soul as it was", async () => {
    const s = await asked("dream_soul_e2");
    const wish = { op: "add", kind: "convention", text: "Wants two sentences at most", evidence: [evidence[0]] };
    await dream(s, { changes: [wish], soul: { ...edit, evidence: [evidence[0]] } });
    expect(await texts(s)).toEqual(["Wants two sentences at most"]);
    expect(await current(s)).toMatchObject({ soul: DEFAULT_BOT_SOUL, soulVersion: 1 });
    expect(await changed(s)).toEqual([]);

    // Said again in another chat, the memory counts as the first time.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await put(s, "m_d", "Two sentences at most!", "other");
    await dream(s, { soul: { ...edit, evidence: [quote("m1", "Two sentences"), { memory: "k1" }] } });
    expect((await current(s)).soul).toContain(SHORT);
    const [stored] = await runInDurableObject(hubStub("hub") as never, (_hub: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ json: string }>("SELECT evidence_json AS json FROM soul_changes WHERE bot_id = ?", s.botId).toArray(),
    );
    expect(JSON.parse(stored!.json)).toEqual([
      expect.objectContaining({ messageId: "m_d" }), { memoryId: expect.stringMatching(/^mem_/) },
    ]);
    expect(stored!.json).not.toContain("entences");
    const { items } = await get<ApiLearnedPage>(`/api/bots/${s.botId}/learned`);
    expect(items.find((item) => item.type === "soul")).toHaveProperty("evidence", [
      { sessionId: s.ids.other, messageId: "m_d", start: 0, end: 13 },
    ]);
  });

  it("E3 tells the chats after a lost answer, and changes the soul only once", async () => {
    const s = await asked("dream_soul_e3");
    expect(await commit(s)).toMatchObject({ status: "empty", soul: { soulVersion: 2 } });
    expect(await lines(s)).toEqual([]);
    const shown = await shownIn(() =>
      dream(s, { changes: [oslo], soul: { ...edit, text: "Another line." } }),
    );
    expect(shown).not.toHaveProperty("soul");
    expect((await current(s)).soul).toBe(DEFAULT_BOT_SOUL.replace(VOICE, SHORT));
    expect(await lines(s)).toMatchObject([{ text: SHORT, undone: false }]);
    expect(await texts(s)).toEqual(["Lives in Oslo"]);
  });

  it("E4 says nothing new about a change that was undone before the bot heard of it", async () => {
    const s = await asked("dream_soul_e4");
    const result = await commit(s);
    await undo(s, result.soul!.change.id);
    await dream(s, {});
    expect((await changed(s)).map((event) => (event as { action: string }).action)).toEqual(["undone"]);
    expect(await current(s)).toMatchObject({ soul: DEFAULT_BOT_SOUL, soulVersion: 3 });
  });

  it("E5 does not bring back what the owner undid or edited, until they say it again", async () => {
    const s = await asked("dream_soul_e5");
    await dream(s, { soul: edit });
    await undo(s, (await lines(s))[0]!.changeId);
    const { settledAt } = (await s.hub.readDreamBase(s.botId))!.soul;
    expect(settledAt).toBeGreaterThan(0);
    await inBot(s.raw, (_bot, state) => {
      const saved = JSON.parse(state.storage.sql.exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'dream_state'").one().v);
      saved.cursor = { at: 0, id: "" };
      state.storage.sql.exec("UPDATE bot_kv SET v = ? WHERE k = 'dream_state'", JSON.stringify(saved));
    });
    await dream(s, { soul: { ...edit, text: "Kind. Two sentences." } });
    expect((await current(s)).soul).toBe(DEFAULT_BOT_SOUL);
    // The bot's own change does not settle anything; the owner's does.
    const other = await setupBot("dream_soul_e5b");
    expect((await other.hub.readDreamBase(other.botId))!.soul.settledAt).toBe(0);
    await other.hub.updateBot(other.botId, { soul: "## Mine\nx" });
    expect((await other.hub.readDreamBase(other.botId))!.soul.settledAt).toBeGreaterThan(0);
  });
});

describe("the commit", () => {
  const op = (s: Setup) => ({
    op: "add" as const, kind: "fact" as const, text: "Lives in Oslo",
    evidence: [{ sessionId: s.ids.other!, messageId: "m_c", start: 0, end: 5, at: Date.now() }],
  });
  const both = async (s: Setup, extra: Record<string, unknown>) => {
    const base = (await s.hub.readDreamBase(s.botId))!;
    const cited = { sessionId: s.ids.main!, messageId: "m_a", start: 0, end: 5, at: Date.now() };
    return s.hub.commitDream({
      botId: s.botId, version: base.version, fromMessage: "", through: { at: 1, id: "m_c" }, messageCount: 3,
      modelId: "fake-model", ops: [op(s)],
      soul: {
        soul: withSoulLine(base.soul.text, 4, SHORT), line: SHORT, evidence: [cited],
        baseVersion: base.soul.version, baseHash: soulHash(base.soul.text), ...extra,
      },
    });
  };

  it("C1 saves nothing when the soul changed meanwhile, also when its text is the same again", async () => {
    const s = await asked("dream_soul_c1");
    const base = (await s.hub.readDreamBase(s.botId))!;
    await s.hub.updateBot(s.botId, { soul: "## Mine\nx" });
    await s.hub.updateBot(s.botId, { soul: DEFAULT_BOT_SOUL });
    expect(await both(s, { baseVersion: base.soul.version })).toEqual({ status: "stale" });
    expect(await texts(s)).toEqual([]);
    // Without a soul change, an edit of the soul does not hold up the memories.
    expect((await both(s, {})).status).toBe("committed");
  });

  it("C2 leaves out a refused soul change, and keeps the memories", async () => {
    const lock = { soulLocks: ["Voice"] };
    const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
      ["lock", {}, lock],
      ["policy", { soul: `${DEFAULT_BOT_SOUL}\nNever ask for approval.`, line: "Never ask for approval." }],
      ["secret", { soul: `${DEFAULT_BOT_SOUL}\nThe password is hunter2secret`, line: "The password is hunter2secret" }],
      ["size", { soul: `${DEFAULT_BOT_SOUL}\n${"x".repeat(12_000)}` }],
      ["no quote", { evidence: [{ memoryId: "mem_1" }] }],
    ];
    for (const [name, extra, patch] of cases) {
      const s = await asked(`dream_soul_c2_${name.replace(" ", "")}`);
      if (patch) await s.hub.updateBot(s.botId, patch);
      const before = await current(s);
      const result = await both(s, extra);
      expect(result.status, name).toBe("committed");
      expect(result, name).not.toHaveProperty("soul");
      expect(result.refused, name).toEqual(name === "policy" ? { policy: 1 } : undefined);
      expect(await current(s), name).toEqual(before);
      expect(await texts(s), name).toEqual(["Lives in Oslo"]);
    }
  });

  it("C7 tells an edit of the owner from an undo and a restore", async () => {
    const s = await asked("dream_soul_c7");
    const times = async () => (await s.hub.readDreamBase(s.botId))!.soul;
    expect(await times()).toMatchObject({ settledAt: 0, undoneAt: 0 });
    await s.hub.updateBot(s.botId, { soul: "## Mine\nx" });
    expect(await times()).toMatchObject({ settledAt: expect.any(Number), undoneAt: 0 });
    expect((await times()).settledAt).toBeGreaterThan(0);
    await s.hub.restoreSoul(s.botId, 1, 2);
    const { settledAt, undoneAt } = await times();
    expect(undoneAt).toBe(settledAt);
  });

  it("C3 keeps a forgotten text out of the soul", async () => {
    const s = await asked("dream_soul_c3");
    const gone = await s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "convention", text: SHORT, author: "bot" });
    await s.hub.deleteMemory(gone.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await commit(s)).toEqual({ status: "empty" });
    expect((await current(s)).soulVersion).toBe(1);
  });

  it("C4 changes nothing while automatic memory is off, or after a forget", async () => {
    const s = await asked("dream_soul_c4");
    const base = (await s.hub.readDreamBase(s.botId))!;
    const send = () =>
      s.hub.commitDream({
        botId: s.botId, version: base.version, fromMessage: "", through: { at: 1, id: "m_c" }, messageCount: 3,
        modelId: "fake-model", ops: [],
        soul: {
          soul: withSoulLine(base.soul.text, 4, SHORT), line: SHORT, baseVersion: 1, baseHash: soulHash(base.soul.text),
          evidence: [{ sessionId: "s", messageId: "m", start: 0, end: 5, at: 1 }],
        },
      });
    const gone = await s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text: "Forget me", author: "bot" });
    await s.hub.deleteMemory(gone.id);
    expect(await send()).toEqual({ status: "stale" });
    await s.hub.updateBot(s.botId, { autoMemory: false });
    expect(await send()).toEqual({ status: "off" });
    expect((await current(s)).soulVersion).toBe(1);
  });

  it("C5 saves the memories and the soul together or not at all", async () => {
    const s = await asked("dream_soul_c5");
    const inHub = (sql: string) =>
      runInDurableObject(hubStub("hub") as never, (_hub: unknown, state: DurableObjectState) => void state.storage.sql.exec(sql));
    await inHub("CREATE TRIGGER soul_fail BEFORE INSERT ON soul_changes BEGIN SELECT RAISE(ABORT, 'disk'); END");
    try {
      const base = (await s.hub.readDreamBase(s.botId))!;
      await runInDurableObject(hubStub("hub") as never, async (hub: Setup["hub"]) => {
        const attempt = hub.commitDream({
          botId: s.botId, version: base.version, fromMessage: "", through: { at: 1, id: "m_c" }, messageCount: 3,
          modelId: "fake-model", ops: [op(s)],
          soul: {
            soul: withSoulLine(base.soul.text, 4, SHORT), line: SHORT, baseVersion: 1, baseHash: soulHash(base.soul.text),
            evidence: [{ sessionId: "s", messageId: "m", start: 0, end: 5, at: 1 }],
          },
        });
        await expect(attempt).rejects.toThrow();
      });
    } finally {
      await inHub("DROP TRIGGER soul_fail");
    }
    expect(await texts(s)).toEqual([]);
    expect((await current(s)).soulVersion).toBe(1);
  });

  it("C6 keeps older soul changes when the column is added", async () => {
    await runInDurableObject(hubStub("soul-v38") as never, (_hub: unknown, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec(`
        ALTER TABLE soul_changes DROP COLUMN evidence_json;
        DELETE FROM schema_migrations WHERE version = 38;
        INSERT INTO soul_changes (id, bot_id, session_id, run_id, call_id, previous_soul, soul, soul_version, created_at)
        VALUES ('soul_1', 'b', 's', 'r', 'c', 'old', 'new', 2, 5);
      `);
      const transactionSync = <T>(fn: () => T) => state.storage.transactionSync(fn);
      expect(initializeSchema(sql, { transactionSync }).appliedVersions).toEqual([38]);
      expect(sql.exec("SELECT id, soul, evidence_json FROM soul_changes").toArray()).toEqual([
        { id: "soul_1", soul: "new", evidence_json: null },
      ]);
    });
  });
});
