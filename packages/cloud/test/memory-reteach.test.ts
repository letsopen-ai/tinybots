import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BotDO } from "../src/bot-do";
import { HubDO } from "../src/hub-do";
import type { HubStore } from "../src/hub/store";
import { hubStub } from "./helpers";

const SUPPRESSED = /had this forgotten/;
const WRONG_QUOTE = /exact words from the chat message/;
const UNCHECKED = "Remembered notes could not be checked for this turn.";

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  raw: DurableObjectStub;
}

interface StoredPrefix {
  instructions: string;
  injectedMemoryKeys: string[];
  lastContextNote: string | null;
  memoryEpoch?: number | null;
  uncheckedMemoryKeys?: string[];
}

const call = (name: string, args: Record<string, unknown>, id: string) => ({
  kind: "toolCall" as const,
  name,
  args,
  id,
});
const say = (text: string) => ({ kind: "text" as const, text });
const save = (text: string, id: string, ownerRequest?: string, scope = "bot") =>
  call(
    "memory_save",
    { text, kind: "fact", scope, ...(ownerRequest ? { owner_request: ownerRequest } : {}) },
    id,
  );

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

const inBot = <T>(s: Setup, fn: (bot: BotDO, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(s.raw as never, async (bot: BotDO, state) => fn(bot, state));

const inHub = <T>(
  hub: Setup["hub"],
  fn: (store: HubStore, state: DurableObjectState) => T | Promise<T>,
) =>
  runInDurableObject(hub, async (instance: HubDO, state) =>
    fn((instance as unknown as { store: HubStore }).store, state),
  );

async function setupBot(name: string): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_teach_${name}`;
  const sessionId = `sess_teach_${name}`;
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Cloudflare AI Gateway",
    configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name: `Bot ${name}`,
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const s = { hub, botId, sessionId, raw: env.BOT.get(env.BOT.idFromName(botId)) };
  await inBot(s, async (bot) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Chat");
  });
  return s;
}

async function start(s: Setup, text: string, turns: unknown[]): Promise<string> {
  await inBot(s, (bot) => bot.scriptTurns(turns as never));
  const sent = await inBot(s, (bot) =>
    bot.sendMessage({ botId: s.botId, sessionId: s.sessionId, sessionTitle: "Chat", text }),
  );
  expect(sent.accepted).toBe(true);
  return sent.run.id as string;
}

const finished = (s: Setup, runId: string) =>
  waitUntil(async () =>
    (await inBot(s, (bot) => bot.listEvents(s.botId, 0))).some(
      (event) => event.type === "run.finished" && event.runId === runId,
    ),
  );

/** Runs one owner turn and returns the output of each finished tool call in it. */
async function turn(s: Setup, text: string, turns: unknown[] = []): Promise<string[]> {
  const runId = await start(s, text, [...turns, say("Done.")]);
  await finished(s, runId);
  return outputs(s, runId);
}

const outputs = async (s: Setup, runId: string) =>
  (await inBot(s, (bot) => bot.getToolCalls(s.botId, runId)))
    .filter((entry) => entry.status !== "started")
    .map((entry) => entry.output ?? "");

const active = async (s: Setup) =>
  (await s.hub.listMemories({ scope: "bot", botId: s.botId })).map((memory) => memory.text);

const suppressed = (s: Setup) =>
  inHub(s.hub, (_store, state) =>
    state.storage.sql
      .exec("SELECT digest FROM memory_suppressions WHERE scope_key = ?", `bot:${s.botId}`)
      .toArray(),
  );

const prefixOf = (s: Setup) =>
  inBot(s, (_bot, state) => {
    const row = state.storage.sql
      .exec<{ prefix_json: string }>(
        "SELECT prefix_json FROM bot_session_prefix WHERE session_id = ?",
        s.sessionId,
      )
      .one();
    return JSON.parse(row.prefix_json) as StoredPrefix;
  });

const seed = (s: Setup, text: string) =>
  s.hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text, author: "owner" });

/** Makes these Hub reads fail while `fn` runs, whichever Hub object answers. */
async function withBrokenReads(
  names: readonly ("getMemoryEpoch" | "listMemories")[],
  fn: () => Promise<void>,
): Promise<void> {
  const hub = HubDO.prototype as unknown as Record<string, unknown>;
  const originals = names.map((name) => [name, hub[name]] as const);
  for (const name of names) {
    hub[name] = async () => {
      throw new Error("memory state is unavailable");
    };
  }
  try {
    await fn();
  } finally {
    for (const [name, original] of originals) hub[name] = original;
  }
}

describe("the owner can teach a forgotten fact again in chat", () => {
  it("R1 saves it again when the owner's latest message asks for it", async () => {
    const s = await setupBot("again");
    const fact = "The owner prefers aisle seats.";
    const memory = await seed(s, fact);
    await turn(s, "Forget my seat preference.", [call("memory_forget", { id: memory.id }, "f1")]);
    expect(await active(s)).toEqual([]);
    expect(await suppressed(s)).toHaveLength(1);

    const [output] = await turn(s, "Sorry, please  Remember that again.", [
      save(fact, "s1", "please remember that again"),
    ]);
    expect(output).toMatch(/^Remembered/);
    expect(await active(s)).toEqual([fact]);
    expect(await suppressed(s)).toEqual([]);
  });

  it("R2 stays forgotten without a request, or with words the owner did not write", async () => {
    const s = await setupBot("refuse");
    const fact = "The owner prefers window seats.";
    await s.hub.deleteMemory((await seed(s, fact)).id);

    const results = await turn(s, "Which seat do I like?", [
      save(fact, "n1"),
      save(fact, "n2", "remember that again"),
      save(fact, "n3", " . "),
    ]);
    expect(results[0]).toMatch(SUPPRESSED);
    expect(results[1]).toMatch(WRONG_QUOTE);
    expect(results[2]).toMatch(WRONG_QUOTE);
    expect(await active(s)).toEqual([]);
    expect(await suppressed(s)).toHaveLength(1);

    // An unneeded or wrong quote never blocks an ordinary save.
    const [plain] = await turn(s, "I also like quiet cars.", [
      save("The owner likes quiet cars.", "n4", "made up words"),
    ]);
    expect(plain).toMatch(/^Remembered/);
  });

  it("R3 does not let a message undo a forget that came after it", async () => {
    const s = await setupBot("order");
    const fact = "The owner prefers the front row.";
    const memory = await seed(s, fact);
    const results = await turn(s, "Forget the front row, then remember it", [
      call("memory_forget", { id: memory.id }, "o1"),
      save(fact, "o2", "remember it"),
    ]);
    expect(results[0]).toMatch(/^Forgotten/);
    expect(results[1]).toMatch(SUPPRESSED);
    expect(await active(s)).toEqual([]);
  });

  it("R4 accepts a request only from a message the owner typed in chat", async () => {
    const s = await setupBot("kinds");
    const fact = "The owner prefers the back row.";
    await s.hub.deleteMemory((await seed(s, fact)).id);
    for (const kind of [
      "owner_button",
      "owner_form_value",
      "routine",
      "work_note",
      "maintenance",
      "party_owner",
      "party_peer",
      null,
    ]) {
      await inBot(s, (bot) => bot.setHoldTool(null, true));
      const id = `k_${kind}`;
      const runId = await start(s, "Remember that again", [
        call("current_time", {}, `hold_${id}`),
        save(fact, id, "remember that again"),
        say("Done."),
      ]);
      await waitUntil(async () =>
        inBot(
          s,
          (_bot, state) =>
            state.storage.sql
              .exec("SELECT call_id FROM bot_parked_tools WHERE run_id = ?", runId)
              .toArray().length === 1,
        ),
      );
      await inBot(s, async (bot, state) => {
        // Only the message changes, so the general write gate still lets the turn save.
        state.storage.sql.exec(
          "UPDATE bot_messages SET source_kind = ? WHERE run_id = ? AND role = 'user'",
          kind,
          runId,
        );
        await bot.setHoldTool(null, false);
        await bot.releaseHeldTool(runId);
      });
      await finished(s, runId);
      expect((await outputs(s, runId)).at(-1), String(kind)).toMatch(WRONG_QUOTE);
    }
    expect(await active(s)).toEqual([]);
  });

  it("R5 lifts only the scope it saves to, and only an older suppression", async () => {
    const hub = hubStub("teach-scope");
    for (const id of ["bot_a", "bot_b"]) await hub.createBot({ id, name: id });
    const fact = "Everyone uses metric units.";
    const input = (botId: string, callId: string, ownerRequestedAt?: number) => ({
      callId,
      runId: `run_${callId}`,
      botId,
      sessionId: `sess_${botId}`,
      scope: "bot" as const,
      kind: "fact" as const,
      text: fact,
      ...(ownerRequestedAt === undefined ? {} : { ownerRequestedAt }),
    });
    const shared = await hub.createMemory({ scope: "global", kind: "fact", text: fact, author: "owner" });
    await hub.deleteMemory(shared.id);
    await inHub(hub, (store, state) => {
      state.storage.sql.exec("UPDATE memory_suppressions SET created_at = 1000");
      expect(() => store.applyMemorySave(input("bot_a", "older", 999))).toThrow(SUPPRESSED);
      expect(() => store.applyMemorySave(input("bot_a", "same", 1000))).toThrow(SUPPRESSED);
      const saved = store.applyMemorySave(input("bot_a", "newer", 1001));
      expect(saved.memory).toMatchObject({ scope: "bot", botId: "bot_a", text: fact });
      // A replayed call returns its first result.
      expect(store.applyMemorySave(input("bot_a", "newer", 1001)).memory.id).toBe(saved.memory.id);
      // Other bots still may not learn it by themselves.
      expect(() => store.applyMemorySave(input("bot_b", "other"))).toThrow(SUPPRESSED);
    });
  });
});

describe("memory epoch", () => {
  it("E1 rises when an existing memory changes, for the bots that can see it", async () => {
    const hub = hubStub("teach-epoch");
    for (const id of ["bot_a", "bot_b"]) await hub.createBot({ id, name: id });
    await inHub(hub, (store) => {
      const epochs = () => [store.getMemoryEpoch("bot_a"), store.getMemoryEpoch("bot_b")];
      const tool = (callId: string) => ({ callId, runId: "run_1", botId: "bot_a", sessionId: "sess_1" });
      const expectRise = (act: () => unknown, rise: [number, number]) => {
        const before = epochs();
        act();
        expect(epochs()).toEqual([before[0]! + rise[0], before[1]! + rise[1]]);
      };
      const own = store.createMemory({ scope: "bot", botId: "bot_a", kind: "fact", text: "One", author: "owner" });
      const shared = store.createMemory({ scope: "global", kind: "fact", text: "Two", author: "owner" });
      expect(epochs()).toEqual([0, 0]);

      expectRise(() => store.updateMemory(own.id, { text: "One edited" }), [1, 0]);
      expectRise(() => store.updateMemory(shared.id, { text: "Two edited" }), [1, 1]);
      expectRise(() => store.deleteMemory(own.id), [1, 0]);
      expectRise(() => store.updateMemory(own.id, { text: "Edited while deleted" }), [0, 0]);
      expectRise(() => store.restoreMemory(own.id), [1, 0]);
      expectRise(() => store.deleteMemory(shared.id), [1, 1]);
      const saved = store.applyMemorySave({ ...tool("c1"), scope: "bot", kind: "fact", text: "Three" });
      const replace = { ...tool("c2"), scope: "bot" as const, kind: "fact" as const, text: "Four", replaces: saved.memory.id };
      expectRise(() => store.applyMemorySave(replace), [1, 0]);
      expectRise(() => store.applyMemorySave(replace), [0, 0]);
      expectRise(() => store.applyMemoryForget({ ...tool("c3"), id: own.id }), [1, 0]);
      // A refused change rolls the epoch back too.
      const refused = { ...tool("c4"), scope: "bot" as const, kind: "fact" as const, text: "Edited while deleted" };
      const current = store.listMemories({ scope: "bot", botId: "bot_a" })[0]!;
      expectRise(() => {
        expect(() => store.applyMemorySave({ ...refused, replaces: current.id })).toThrow(SUPPRESSED);
      }, [0, 0]);
    });
  });

  it("E2 keeps the prompt frozen and lists no memories while nothing changed", async () => {
    const s = await setupBot("frozen");
    await seed(s, "The owner drinks green tea.");
    await turn(s, "Hello");
    const first = await prefixOf(s);
    expect(first.instructions).toContain("green tea");
    const lists = vi.spyOn(HubDO.prototype, "listMemories");
    try {
      await turn(s, "Hello again");
      expect(lists).not.toHaveBeenCalled();
    } finally {
      lists.mockRestore();
    }
    expect((await prefixOf(s)).instructions).toBe(first.instructions);
  });

  it.each([
    { name: "closed", broken: ["getMemoryEpoch", "listMemories"] as const },
    { name: "closed_list", broken: ["listMemories"] as const },
  ])("E3 drops every remembered note when $broken cannot confirm them", async ({ name, broken }) => {
    const s = await setupBot(name);
    const memory = await seed(s, "The owner drinks oolong tea.");
    await seed(s, "The owner owns a red bicycle.");
    await turn(s, "Hello");
    expect((await prefixOf(s)).instructions).toContain("oolong");

    await s.hub.deleteMemory(memory.id);
    await withBrokenReads(broken, async () => {
      await turn(s, "What do I drink?");
      const closed = await prefixOf(s);
      expect(JSON.stringify(closed)).not.toMatch(/oolong|bicycle/);
      expect(closed.lastContextNote).toContain(UNCHECKED);
      expect(closed.memoryEpoch).toBeNull();
      expect(closed.uncheckedMemoryKeys).toHaveLength(2);

      // A second failure keeps the same prompt and still knows what to check later.
      await turn(s, "Are you there?");
      const still = await prefixOf(s);
      expect(still.instructions).toBe(closed.instructions);
      expect(still.uncheckedMemoryKeys).toEqual(closed.uncheckedMemoryKeys);
    });

    await turn(s, "And now?");
    const open = await prefixOf(s);
    expect(open.lastContextNote).toContain(`Forgotten remembered note id=${memory.id}`);
    expect(open.instructions).toContain("bicycle");
    expect(JSON.stringify(open)).not.toContain("oolong");
    expect(open.uncheckedMemoryKeys).toEqual([]);
    expect(open.memoryEpoch).toEqual(expect.any(Number));
  });

  it("E4 gives the notes back after a failure when nothing was forgotten", async () => {
    const s = await setupBot("recover");
    await seed(s, "The owner drinks black coffee.");
    await turn(s, "Hello");
    await withBrokenReads(["getMemoryEpoch", "listMemories"], async () => {
      await turn(s, "Hello?");
      expect(JSON.stringify(await prefixOf(s))).not.toContain("black coffee");
    });
    await turn(s, "What do I drink?");
    const open = await prefixOf(s);
    expect(open.lastContextNote).toContain("black coffee");
    expect(open.injectedMemoryKeys).toHaveLength(1);
    expect(open.uncheckedMemoryKeys).toEqual([]);
  });

  it("E5 checks a prompt stored before epochs existed", async () => {
    const s = await setupBot("older");
    const memory = await seed(s, "The owner drinks mint tea.");
    await turn(s, "Hello");
    const { memoryEpoch: _epoch, uncheckedMemoryKeys: _keys, ...older } = await prefixOf(s);
    await inBot(s, (_bot, state) => {
      state.storage.sql.exec(
        "UPDATE bot_session_prefix SET prefix_json = ? WHERE session_id = ?",
        JSON.stringify(older),
        s.sessionId,
      );
    });
    await s.hub.deleteMemory(memory.id);
    await turn(s, "Hello again");
    const open = await prefixOf(s);
    expect(open.lastContextNote).toContain(`Forgotten remembered note id=${memory.id}`);
    expect(open.instructions).not.toContain("mint tea");
  });
});

describe("Hub records", () => {
  it("K1 refuses to read a conversation of an unknown kind", async () => {
    const hub = hubStub("teach-kind");
    await hub.createBot({ id: "bot_k", name: "Kind" });
    for (const kind of ["chat", "work"] as const) {
      await hub.createSession({ id: `sess_${kind}`, botId: "bot_k", title: kind, kind });
    }
    await inHub(hub, (store, state) => {
      const sql = state.storage.sql;
      // The real table refuses other kinds; a newer version might not.
      sql.exec("CREATE TABLE sessions_copy AS SELECT * FROM sessions");
      sql.exec("DROP TABLE sessions");
      sql.exec("ALTER TABLE sessions_copy RENAME TO sessions");
      expect(store.getSession("sess_chat")!.kind).toBe("chat");
      expect(store.getSession("sess_work")!.kind).toBe("work");
      for (const kind of ["party", "", "Chat"]) {
        sql.exec("UPDATE sessions SET kind = ? WHERE id = 'sess_work'", kind);
        expect(() => store.getSession("sess_work")).toThrow("stored session kind is unknown");
      }
      expect(store.listSessions("bot_k").map((session) => session.id)).toEqual(["sess_chat"]);
    });
  });

  it("D1 deletes a bot's own memories and tool records with the bot", async () => {
    const hub = hubStub("teach-delete");
    for (const id of ["bot_a", "bot_b"]) await hub.createBot({ id, name: id });
    const saveAs = (botId: string, scope: "bot" | "global", text: string) =>
      hub.applyMemorySave({
        callId: text,
        runId: `run_${botId}`,
        botId,
        sessionId: `sess_${botId}`,
        scope,
        kind: "fact",
        text,
      });
    await saveAs("bot_a", "bot", "Private to A");
    const forgotten = await saveAs("bot_a", "bot", "Forgotten by A");
    await hub.deleteMemory(forgotten.memory.id);
    await saveAs("bot_a", "global", "Shared by A");
    await saveAs("bot_b", "bot", "Private to B");

    expect(await hub.deleteBot("bot_a")).toBe(true);
    await inHub(hub, (store, state) => {
      const left = store.listMemories({ includeDeleted: true }).map((memory) => memory.text);
      expect(left.sort()).toEqual(["Private to B", "Shared by A"]);
      expect(store.searchMemories("Private").map((memory) => memory.text)).toEqual(["Private to B"]);
      const calls = state.storage.sql
        .exec<{ bot_id: string }>("SELECT bot_id FROM memory_tool_calls")
        .toArray();
      expect(calls.map((entry) => entry.bot_id)).toEqual(["bot_b"]);
      expect(
        state.storage.sql
          .exec("SELECT key FROM hub_settings WHERE key = '__memory_epoch:bot:bot_a'")
          .toArray(),
      ).toEqual([]);
    });
  });
});
