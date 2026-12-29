import {
  MAX_MEMORY_CHARS,
  MEMORY_RANDOM_TEXT_MESSAGE,
  type ApiHistory,
  type ApiMemory,
} from "@tinybots/protocol";
import { describe, expect, it } from "vitest";
import { asksToSave } from "../src/memory";
import { api, get, inBot, setupBot, type Setup } from "./deck-helpers";

const RANDOM = "Badge Zk3Qp9Xw7Lm2Vt8Rb5Nc4Hd6Jf";
const create = (s: Setup, text: string, saveAnyway?: boolean) =>
  api(`/api/bots/${s.botId}/memories`, { text, kind: "fact", scope: "bot", ...(saveAnyway ? { saveAnyway } : {}) });
const problem = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string } }).error;

describe("the owner's own memories", () => {
  it("holds 1,000 characters and not one more", async () => {
    const s = await setupBot("limits_length");
    expect((await create(s, "a ".repeat(MAX_MEMORY_CHARS / 2 - 1) + "ab")).status).toBe(201);
    const refused = await create(s, "b ".repeat(MAX_MEMORY_CHARS / 2) + "b");
    expect(refused.status).toBe(400);
    expect(await problem(refused)).toMatchObject({ code: "memory_invalid_text", message: expect.stringContaining("1000") });
  });

  it("asks once about random text, and never saves a known key shape", async () => {
    const s = await setupBot("limits_random");
    const asked = await create(s, RANDOM);
    expect(asked.status).toBe(400);
    expect(await problem(asked)).toEqual({ code: "memory_random", message: MEMORY_RANDOM_TEXT_MESSAGE });
    const saved = await create(s, RANDOM, true);
    expect(saved.status).toBe(201);
    const { memory } = (await saved.json()) as { memory: ApiMemory };
    const key = "Use sk-" + "abcdefghij0123456789" + " for it";
    for (const text of [key, "password: " + "hunter2secret"]) {
      expect(await problem(await create(s, text, true)), text).toMatchObject({ code: "memory_secret" });
    }

    const edit = (text: string, saveAnyway?: boolean) =>
      api(`/api/memories/${memory.id}`, { text, saveAnyway }, "PATCH");
    expect(await problem(await edit(`${RANDOM} two`))).toMatchObject({ code: "memory_random" });
    expect((await edit(`${RANDOM} two`, true)).status).toBe(200);
    expect(await problem(await edit(key, true))).toMatchObject({ code: "memory_secret" });
  });

  it("refuses random text from a bot", async () => {
    const s = await setupBot("limits_bot_random");
    await inBot(s.raw, (bot) => bot.scriptTurns([
      { kind: "toolCall", name: "memory_save", args: { text: RANDOM, kind: "fact", scope: "bot" }, id: "call_random" },
      { kind: "text", text: "Done." },
    ]));
    await s.send("main", `Remember this: ${RANDOM}`);
    expect(await s.hub.listMemories({ scope: "bot", botId: s.botId })).toEqual([]);
  });
});

describe("memories that do not fit in a prompt", () => {
  it("says how many a run saw, once, and nothing when it saw all", async () => {
    const s = await setupBot("limits_use");
    const uses = async () =>
      (await get<ApiHistory>(`/api/bots/${s.botId}/sessions/${s.ids.main}/messages`)).memoryUses;
    const talk = async (text: string) => {
      await inBot(s.raw, (bot) => bot.scriptTurns([{ kind: "text", text: "Ok." }]));
      await s.send("main", text);
    };
    await create(s, "Likes tea");
    await talk("Hello");
    expect(await uses()).toEqual([]);

    for (let i = 0; i < 30; i += 1) await create(s, `Note ${i}: ${"plain words about nothing ".repeat(30)}`);
    await talk("Hello again");
    const [use, ...rest] = (await uses())!;
    expect(rest).toEqual([]);
    expect(use!.total).toBe(31);
    expect(use!.used).toBeGreaterThan(10);
    expect(use!.used).toBeLessThan(31);
    const events = (await s.events()).filter((event) => event.type === "run.memory");
    expect(events).toMatchObject([{ sessionId: s.ids.main, ...use }]);
    expect(JSON.stringify(events)).not.toContain("plain words");
  });
});

describe("asking to save", () => {
  it("finds the request in the owner's words, in many languages", () => {
    for (const words of [
      "save this", "Please remember that recipe", "don't forget this", "add it to your memory", "Keep this in mind",
      "把这个记住", "帮我保存一下", "覚えておいて", "기억해 줘", "Husk dette", "Merk dir das", "Retiens ça", "guarda esto", "Запомни это",
    ]) expect(asksToSave(words), words).toBe(true);
    for (const words of [
      "what does this page say?", "read my notes", "ok", "don't save this", "Do not remember it", "不要保存", "别记住", "savings account", "",
    ]) expect(asksToSave(words), words).toBe(false);
  });
});
