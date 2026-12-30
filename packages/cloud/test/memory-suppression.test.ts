import { createHmac } from "node:crypto";
import {
  createExecutionContext,
  env,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleApi, hubErrorFrom } from "../src/api/index";
import {
  HubError,
  MEMORY_RETENTION_MS,
  MEMORY_SUPPRESSED_MESSAGE,
  normalizeCanonicalMemory,
} from "../src/hub/store";
import { initializeSchema } from "../src/hub/schema";
import type { HubDO } from "../src/hub-do";
import { hubStub as makeHubStub } from "./helpers";

type HubStub = ReturnType<typeof makeHubStub>;

type SuppressionRow = {
  scope_key: string;
  digest: string;
  reason: string;
  created_at: number;
};

const SUPPRESSION_KEY = "__memory_suppression_key";

function hubStub(name: string): HubStub {
  return makeHubStub(name);
}

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return handleApi(request, env, createExecutionContext(), {
    deviceId: "dev_memory_suppression",
  });
}

async function expectMemoryError(
  stub: HubStub,
  invoke: (hub: HubDO) => unknown,
  code: string,
  message?: string,
): Promise<Error> {
  let caught: Error | null = null;
  await runInDurableObject(stub, async (hub) => {
    try {
      await invoke(hub);
    } catch (error) {
      caught = error as Error;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { code?: unknown }).code).toBe(code);
      if (message !== undefined) expect(caught.message).toBe(message);
      return;
    }
    throw new Error(`Expected rejection with code ${code}`);
  });
  if (!caught) throw new Error(`Expected rejection with code ${code}`);
  return caught;
}

async function suppressionRows(stub: HubStub, scopeKey?: string): Promise<SuppressionRow[]> {
  let rows: SuppressionRow[] = [];
  await runInDurableObject(stub, (_instance, state) => {
    rows = scopeKey
      ? state.storage.sql
          .exec<SuppressionRow>(
            "SELECT * FROM memory_suppressions WHERE scope_key = ? ORDER BY digest",
            scopeKey,
          )
          .toArray()
      : state.storage.sql
          .exec<SuppressionRow>("SELECT * FROM memory_suppressions ORDER BY scope_key, digest")
          .toArray();
  });
  return rows;
}

async function scalar(stub: HubStub, query: string, ...params: unknown[]): Promise<number> {
  let value = 0;
  await runInDurableObject(stub, (_instance, state) => {
    value =
      state.storage.sql
        .exec<{ value: number }>(query, ...params)
        .toArray()[0]?.value ?? 0;
  });
  return value;
}

async function storedSuppressionKey(stub: HubStub): Promise<string | null> {
  let value: string | null = null;
  await runInDurableObject(stub, (_instance, state) => {
    value =
      state.storage.sql
        .exec<{ value_json: string }>(
          "SELECT value_json FROM hub_settings WHERE key = ?",
          SUPPRESSION_KEY,
        )
        .toArray()[0]?.value_json ?? null;
  });
  return value;
}

function saveInput(botId: string, text: string, input: {
  scope?: "bot" | "global";
  callId?: string;
  runId?: string;
  kind?: "preference" | "fact" | "convention";
  replaces?: string;
} = {}) {
  return {
    callId: input.callId ?? "call_save",
    runId: input.runId ?? "run_save",
    botId,
    sessionId: `sess_${botId}`,
    scope: input.scope ?? ("bot" as const),
    kind: input.kind ?? ("fact" as const),
    text,
    ...(input.replaces ? { replaces: input.replaces } : {}),
  };
}

function forgetInput(botId: string, id: string, input: {
  callId?: string;
  runId?: string;
} = {}) {
  return {
    callId: input.callId ?? "call_forget",
    runId: input.runId ?? "run_forget",
    botId,
    sessionId: `sess_${botId}`,
    id,
  };
}

describe("forgotten facts stay forgotten", () => {
  it("T1 refuses a bot memory forgotten moments ago after case and spacing changes", async () => {
    const stub = hubStub("suppress-t1");
    const botId = "bot_sup_t1";
    await stub.createBot({ id: botId, name: "Suppression T1" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner drinks jasmine tea.", { callId: "t1_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t1_forget" }),
    );

    const error = await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, "  THE OWNER   drinks jasmine tea  ", {
            callId: "t1_save_again",
            runId: "run_again",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );
    expect(error.message).not.toContain("memory already exists");
    expect(error.message).not.toContain("jasmine");

    expect(await stub.listMemories({ scope: "bot", botId })).toEqual([]);
    const rows = await suppressionRows(stub, `bot:${botId}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("bot_forget");
  });

  it("T2 refuses a bot save after the owner deletes the memory", async () => {
    const stub = hubStub("suppress-t2");
    const botId = "bot_sup_t2";
    await stub.createBot({ id: botId, name: "Suppression T2" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner prefers window seats.", { callId: "t2_save" }),
    );
    await stub.deleteMemory(saved.memory.id);

    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, "The owner prefers window seats.", {
            callId: "t2_save_again",
            runId: "run_again",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );
    expect(await stub.listMemories({ scope: "bot", botId })).toEqual([]);
    const rows = await suppressionRows(stub, `bot:${botId}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("owner_delete");
  });

  it("T3 refuses a global save after a bot-scoped forget of the same fact", async () => {
    const stub = hubStub("suppress-t3");
    const botId = "bot_sup_t3";
    await stub.createBot({ id: botId, name: "Suppression T3" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner uses a standing desk.", { callId: "t3_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t3_forget" }),
    );

    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, "The owner uses a standing desk.", {
            scope: "global",
            callId: "t3_save_global",
            runId: "run_global",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );
    expect(await stub.listMemories({ scope: "global", botId: null })).toEqual([]);
  });

  it("T4 refuses saves in either scope for any bot after a global forget", async () => {
    const stub = hubStub("suppress-t4");
    const botA = "bot_sup_t4_a";
    const botB = "bot_sup_t4_b";
    await stub.createBot({ id: botA, name: "Suppression T4 A" });
    await stub.createBot({ id: botB, name: "Suppression T4 B" });
    const saved = await stub.applyMemorySave(
      saveInput(botA, "The team speaks Portuguese on Fridays.", {
        scope: "global",
        callId: "t4_save",
      }),
    );
    await stub.applyMemoryForget(
      forgetInput(botA, saved.memory.id, { callId: "t4_forget" }),
    );

    for (const [botId, scope, callId] of [
      [botA, "bot", "t4_a_bot"],
      [botB, "bot", "t4_b_bot"],
      [botB, "global", "t4_b_global"],
    ] as const) {
      await expectMemoryError(
        stub,
        (hub) =>
          hub.applyMemorySave(
            saveInput(botId, "The team speaks Portuguese on Fridays.", {
              scope,
              callId,
              runId: `run_${callId}`,
            }),
          ),
        "memory_suppressed",
        MEMORY_SUPPRESSED_MESSAGE,
      );
    }
    expect(await stub.listMemories({ scope: "global", botId: null })).toEqual([]);
    expect(await stub.listMemories({ scope: "bot", botId: botA })).toEqual([]);
    expect(await stub.listMemories({ scope: "bot", botId: botB })).toEqual([]);
  });

  it("T5 keeps one bot's forget away from another bot's own scope", async () => {
    const stub = hubStub("suppress-t5");
    const botA = "bot_sup_t5_a";
    const botB = "bot_sup_t5_b";
    await stub.createBot({ id: botA, name: "Suppression T5 A" });
    await stub.createBot({ id: botB, name: "Suppression T5 B" });
    const saved = await stub.applyMemorySave(
      saveInput(botA, "Owner keeps spare batteries in the kitchen.", {
        callId: "t5_save_a",
      }),
    );
    await stub.applyMemoryForget(
      forgetInput(botA, saved.memory.id, { callId: "t5_forget_a" }),
    );

    const other = await stub.applyMemorySave(
      saveInput(botB, "Owner keeps spare batteries in the kitchen.", {
        callId: "t5_save_b",
        runId: "run_b",
      }),
    );
    expect(other.action).toBe("saved");
    expect(
      (await stub.listMemories({ scope: "bot", botId: botB })).map((memory) => memory.text),
    ).toEqual(["Owner keeps spare batteries in the kitchen."]);

    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botA, "Owner keeps spare batteries in the kitchen.", {
            callId: "t5_save_a_again",
            runId: "run_a_again",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );
  });

  it("T6 allows saving an old fact again after a replacement", async () => {
    const stub = hubStub("suppress-t6");
    const botId = "bot_sup_t6";
    await stub.createBot({ id: botId, name: "Suppression T6" });
    const first = await stub.applyMemorySave(
      saveInput(botId, "The owner reads paper newspapers.", { callId: "t6_save_x" }),
    );
    const replaced = await stub.applyMemorySave(
      saveInput(botId, "The owner reads online newspapers.", {
        callId: "t6_replace",
        runId: "run_replace",
        replaces: first.memory.id,
      }),
    );
    expect(replaced.action).toBe("replaced");
    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual([]);

    const savedAgain = await stub.applyMemorySave(
      saveInput(botId, "The owner reads paper newspapers.", {
        callId: "t6_save_x_again",
        runId: "run_x_again",
      }),
    );
    expect(savedAgain.action).toBe("saved");
    const active = await stub.listMemories({ scope: "bot", botId });
    expect(active.map((memory) => memory.text).sort()).toEqual([
      "The owner reads online newspapers.",
      "The owner reads paper newspapers.",
    ]);
  });

  it("T7 rolls back a refused replacement completely", async () => {
    const stub = hubStub("suppress-t7");
    const botId = "bot_sup_t7";
    await stub.createBot({ id: botId, name: "Suppression T7" });
    const forgotten = await stub.applyMemorySave(
      saveInput(botId, "The owner avoids coriander.", { callId: "t7_save_x" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, forgotten.memory.id, { callId: "t7_forget_x" }),
    );
    const kept = await stub.applyMemorySave(
      saveInput(botId, "The owner enjoys cardamom.", {
        callId: "t7_save_y",
        runId: "run_y",
      }),
    );

    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, "The owner avoids coriander.", {
            callId: "t7_replace_y",
            runId: "run_replace",
            replaces: kept.memory.id,
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );

    expect((await stub.getMemory(kept.memory.id))?.deletedAt).toBeNull();
    expect((await stub.listMemories({ scope: "bot", botId })).map((memory) => memory.id)).toEqual([
      kept.memory.id,
    ]);
    expect(
      await scalar(
        stub,
        "SELECT COUNT(*) AS value FROM memory_tool_calls WHERE call_id = ?",
        "t7_replace_y",
      ),
    ).toBe(0);
    expect(await suppressionRows(stub, `bot:${botId}`)).toHaveLength(1);
  });

  it("T8 lets the owner restore a forgotten memory and lifts its suppression", async () => {
    const stub = hubStub("hub");
    const botId = "bot_sup_t8";
    await stub.createBot({ id: botId, name: "Suppression T8" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner restores this fact.", { callId: "t8_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t8_forget" }),
    );

    const response = await api(`/api/memories/${saved.memory.id}/restore`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { memory: { id: string; text: string } };
    expect(body.memory.text).toBe("The owner restores this fact.");
    expect((await stub.getMemory(body.memory.id))?.deletedAt).toBeNull();
    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual([]);
    expect(
      (await stub.listMemories({ scope: "bot", botId })).map((memory) => memory.id),
    ).toEqual([saved.memory.id]);
  });

  it("T9 lets the owner create the fact again through the API", async () => {
    const stub = hubStub("hub");
    const botId = "bot_sup_t9";
    await stub.createBot({ id: botId, name: "Suppression T9" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner starts work at seven.", { callId: "t9_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t9_forget" }),
    );

    const response = await api(`/api/bots/${botId}/memories`, {
      method: "POST",
      body: JSON.stringify({
        text: "The owner starts work at seven.",
        kind: "fact",
        scope: "bot",
      }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { memory: { text: string } };
    expect(body.memory.text).toBe("The owner starts work at seven.");
    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual([]);
    expect(
      (await stub.listMemories({ scope: "bot", botId })).map((memory) => memory.text),
    ).toEqual(["The owner starts work at seven."]);
  });

  it("T10 keeps suppressions when an owner create fails length or secret checks", async () => {
    const stub = hubStub("hub");
    const botId = "bot_sup_t10";
    await stub.createBot({ id: botId, name: "Suppression T10" });
    const longText = "Long repeated note ".repeat(60).trim();
    const secretText = "The pass" + "word is hunter2";
    const longId = "mem_sup_t10_long";
    const secretId = "mem_sup_t10_secret";
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO memories
           (id, scope, bot_id, kind, text, canonical_text, created_at, updated_at, deleted_at)
         VALUES (?, 'bot', ?, 'fact', ?, ?, 1, 1, NULL),
                (?, 'bot', ?, 'fact', ?, ?, 1, 1, NULL)`,
        longId,
        botId,
        longText,
        normalizeCanonicalMemory(longText),
        secretId,
        botId,
        secretText,
        normalizeCanonicalMemory(secretText),
      );
    });
    await stub.deleteMemory(longId);
    await stub.deleteMemory(secretId);
    const before = await suppressionRows(stub, `bot:${botId}`);
    expect(before).toHaveLength(2);

    const tooLong = await api(`/api/bots/${botId}/memories`, {
      method: "POST",
      body: JSON.stringify({ text: longText, kind: "fact", scope: "bot" }),
    });
    expect(tooLong.status).toBe(400);
    expect(((await tooLong.json()) as { error: { code: string } }).error.code).toBe(
      "memory_invalid_text",
    );

    const secret = await api(`/api/bots/${botId}/memories`, {
      method: "POST",
      body: JSON.stringify({ text: secretText, kind: "fact", scope: "bot" }),
    });
    expect(secret.status).toBe(400);
    expect(((await secret.json()) as { error: { code: string } }).error.code).toBe(
      "memory_secret",
    );

    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual(before);
    expect(await stub.listMemories({ scope: "bot", botId })).toEqual([]);
  });

  it("T11 returns the first forget result and keeps one suppression on replay", async () => {
    const stub = hubStub("suppress-t11");
    const botId = "bot_sup_t11";
    await stub.createBot({ id: botId, name: "Suppression T11" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "The owner walks to the market.", { callId: "t11_save" }),
    );
    const input = forgetInput(botId, saved.memory.id, {
      callId: "t11_forget",
      runId: "run_forget",
    });
    const first = await stub.applyMemoryForget(input);
    const rowsAfterFirst = await suppressionRows(stub, `bot:${botId}`);
    const second = await stub.applyMemoryForget(input);

    expect(second).toEqual(first);
    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual(rowsAfterFirst);
    expect(rowsAfterFirst).toHaveLength(1);
    expect(
      await scalar(
        stub,
        "SELECT COUNT(*) AS value FROM memory_tool_calls WHERE call_id = ?",
        "t11_forget",
      ),
    ).toBe(1);
  });

  it("T12 purges plaintext after 30 days but keeps the suppression", async () => {
    const stub = hubStub("suppress-t12");
    const botId = "bot_sup_t12";
    await stub.createBot({ id: botId, name: "Suppression T12" });
    const secretFact = "Owner keeps a brass compass in the attic.";
    const saved = await stub.applyMemorySave(
      saveInput(botId, secretFact, { callId: "t12_save_x" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t12_forget_x" }),
    );

    const old = Date.now() - (MEMORY_RETENTION_MS + 24 * 60 * 60 * 1000);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE memories SET deleted_at = ?, updated_at = ? WHERE id = ?",
        old,
        old,
        saved.memory.id,
      );
      state.storage.sql.exec(
        "UPDATE memory_tool_calls SET created_at = ? WHERE memory_id = ?",
        old,
        saved.memory.id,
      );
    });

    await stub.applyMemorySave(
      saveInput(botId, "Owner keeps a folding umbrella by the door.", {
        callId: "t12_save_y",
        runId: "run_y",
      }),
    );

    expect(await stub.getMemory(saved.memory.id)).toBeNull();
    expect(
      await scalar(
        stub,
        "SELECT COUNT(*) AS value FROM memory_tool_calls WHERE memory_id = ?",
        saved.memory.id,
      ),
    ).toBe(0);

    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, secretFact, {
            callId: "t12_save_x_again",
            runId: "run_x_again",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );

    const canonical = normalizeCanonicalMemory(secretFact);
    let memoryText = "";
    let toolCallText = "";
    await runInDurableObject(stub, (_instance, state) => {
      memoryText = JSON.stringify(
        state.storage.sql.exec("SELECT * FROM memories").toArray(),
      ).toLowerCase();
      toolCallText = JSON.stringify(
        state.storage.sql.exec("SELECT * FROM memory_tool_calls").toArray(),
      ).toLowerCase();
    });
    expect(memoryText).not.toContain(canonical);
    expect(memoryText).not.toContain("brass compass");
    expect(toolCallText).not.toContain(canonical);
    expect(toolCallText).not.toContain("brass compass");
    expect(await suppressionRows(stub, `bot:${botId}`)).toHaveLength(1);
  });

  it("T13 stores only a 64-character hex digest with no memory text", async () => {
    const stub = hubStub("suppress-t13");
    const botId = "bot_sup_t13";
    await stub.createBot({ id: botId, name: "Suppression T13" });
    const text = "Owner keeps a brass compass in the attic.";
    const saved = await stub.applyMemorySave(
      saveInput(botId, text, { callId: "t13_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t13_forget" }),
    );

    let rows: Array<Record<string, SqlStorageValue>> = [];
    await runInDurableObject(stub, (_instance, state) => {
      rows = state.storage.sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM memory_suppressions")
        .toArray();
    });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(Object.keys(row).sort()).toEqual(["created_at", "digest", "reason", "scope_key"]);
    expect(row.scope_key).toBe(`bot:${botId}`);
    expect(row.reason).toBe("bot_forget");
    expect(String(row.digest)).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof row.created_at).toBe("number");
    const serialized = JSON.stringify(row).toLowerCase();
    expect(serialized).not.toContain("brass compass");
    expect(serialized).not.toContain(normalizeCanonicalMemory(text));
    expect(serialized).not.toContain(text.toLowerCase());
  });

  it("T14 keeps the same key and refusal after the Hub object restarts", async () => {
    const stub = hubStub("suppress-t14");
    const botId = "bot_sup_t14";
    await stub.createBot({ id: botId, name: "Suppression T14" });
    const saved = await stub.applyMemorySave(
      saveInput(botId, "Owner keeps the winter coat upstairs.", { callId: "t14_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botId, saved.memory.id, { callId: "t14_forget" }),
    );
    const keyBefore = await storedSuppressionKey(stub);
    const rowsBefore = await suppressionRows(stub, `bot:${botId}`);
    expect(keyBefore).not.toBeNull();
    const parsedKey = JSON.parse(keyBefore!) as string;
    expect(parsedKey).toMatch(/^[0-9a-f]{64}$/);

    await evictDurableObject(stub as never);
    await runInDurableObject(stub as never, async () => undefined);

    expect(await storedSuppressionKey(stub)).toBe(keyBefore);
    expect(await suppressionRows(stub, `bot:${botId}`)).toEqual(rowsBefore);
    await expectMemoryError(
      stub,
      (hub) =>
        hub.applyMemorySave(
          saveInput(botId, "Owner keeps the winter coat upstairs.", {
            callId: "t14_save_again",
            runId: "run_again",
          }),
        ),
      "memory_suppressed",
      MEMORY_SUPPRESSED_MESSAGE,
    );
  });

  it("T15 upgrades a version 32 database without changing memories or adding suppressions", async () => {
    const stub = hubStub("suppress-t15");
    const botId = "bot_sup_t15";
    await stub.createBot({ id: botId, name: "Suppression T15" });
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO memories
           (id, scope, bot_id, kind, text, canonical_text, created_at, updated_at)
         VALUES ('mem_sup_t15', 'bot', ?, 'fact', 'Existing memory before upgrade.', ?, 10, 20)`,
        botId,
        "existing memory before upgrade",
      );
      sql.exec("DROP TABLE IF EXISTS memory_suppressions");
      sql.exec("DELETE FROM schema_migrations WHERE version = 33");
      sql.exec("DELETE FROM hub_settings WHERE key = ?", SUPPRESSION_KEY);
    });

    let result: ReturnType<typeof initializeSchema> | null = null;
    let before: unknown;
    let after: unknown;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      before = sql
        .exec("SELECT id, scope, bot_id, kind, text, canonical_text, created_at, updated_at FROM memories ORDER BY id")
        .toArray();
      result = initializeSchema(sql, {
        transactionSync: (fn) => state.storage.transactionSync(fn),
      });
      after = sql
        .exec("SELECT id, scope, bot_id, kind, text, canonical_text, created_at, updated_at FROM memories ORDER BY id")
        .toArray();
      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_suppressions'",
        )
        .toArray();
      expect(tables).toHaveLength(1);
    });

    expect(result).not.toBeNull();
    expect(result!.appliedVersions).toEqual([33]);
    expect(result!.version).toBe(39);
    expect(after).toEqual(before);
    expect(await suppressionRows(stub)).toEqual([]);
    expect(await storedSuppressionKey(stub)).toBeNull();
  });

  it("T16 throws on a malformed stored key and never replaces it", async () => {
    const stub = hubStub("suppress-t16");
    const botId = "bot_sup_t16";
    await stub.createBot({ id: botId, name: "Suppression T16" });
    const seed = await stub.applyMemorySave(
      saveInput(botId, "Seed memory for key creation.", { callId: "t16_seed" }),
    );
    expect(await storedSuppressionKey(stub)).not.toBeNull();

    for (const bad of ["not-json-key", JSON.stringify("abcd")]) {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE hub_settings SET value_json = ? WHERE key = ?",
          bad,
          SUPPRESSION_KEY,
        );
      });

      let caught: Error | null = null;
      await runInDurableObject(stub, async (hub) => {
        try {
          await hub.applyMemorySave(
            saveInput(botId, "Memory that must not save with a bad key.", {
              callId: `t16_save_${bad}`,
              runId: `t16_run_${bad}`,
            }),
          );
        } catch (error) {
          caught = error as Error;
        }
      });
      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message.length).toBeGreaterThan(0);
      expect(caught!.message).not.toContain(bad);
      expect(caught!.message).not.toContain(SUPPRESSION_KEY);
      expect(await storedSuppressionKey(stub)).toBe(bad);
    }

    expect((await stub.listMemories({ scope: "bot", botId })).map((memory) => memory.id)).toEqual([
      seed.memory.id,
    ]);
  });

  it("T17 maps memory_suppressed errors to HTTP 409", () => {
    const fromHubError = hubErrorFrom(
      new HubError("memory_suppressed", MEMORY_SUPPRESSED_MESSAGE),
    );
    expect(fromHubError).toEqual({
      code: "memory_suppressed",
      status: 409,
      message: MEMORY_SUPPRESSED_MESSAGE,
    });
    const fromMessage = hubErrorFrom(new Error(MEMORY_SUPPRESSED_MESSAGE));
    expect(fromMessage).toEqual({
      code: "memory_suppressed",
      status: 409,
      message: MEMORY_SUPPRESSED_MESSAGE,
    });
    expect(MEMORY_SUPPRESSED_MESSAGE.toLowerCase()).not.toContain("memory already exists");
  });

  it("deleteBot removes only that bot's suppressions", async () => {
    const stub = hubStub("suppress-delete-bot");
    const botA = "bot_sup_delete_a";
    const botB = "bot_sup_delete_b";
    await stub.createBot({ id: botA, name: "Delete A" });
    await stub.createBot({ id: botB, name: "Delete B" });
    const savedA = await stub.applyMemorySave(
      saveInput(botA, "Owner likes the blue mug.", { callId: "delete_a_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botA, savedA.memory.id, { callId: "delete_a_forget" }),
    );
    const savedB = await stub.applyMemorySave(
      saveInput(botB, "Owner likes the green mug.", { callId: "delete_b_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botB, savedB.memory.id, { callId: "delete_b_forget" }),
    );
    const globalSaved = await stub.applyMemorySave(
      saveInput(botA, "All bots use metric units.", {
        scope: "global",
        callId: "delete_global_save",
      }),
    );
    await stub.applyMemoryForget(
      forgetInput(botA, globalSaved.memory.id, { callId: "delete_global_forget" }),
    );

    expect(await stub.deleteBot(botA)).toBe(true);
    const remaining = await suppressionRows(stub);
    expect(remaining.map((row) => row.scope_key).sort()).toEqual(
      ["bot:" + botB, "global"].sort(),
    );
  });

  it("failed forgets, deletes and restores leave suppressions alone", async () => {
    const stub = hubStub("suppress-failures");
    const botA = "bot_sup_fail_a";
    const botB = "bot_sup_fail_b";
    await stub.createBot({ id: botA, name: "Failure A" });
    await stub.createBot({ id: botB, name: "Failure B" });
    await expectMemoryError(
      stub,
      (hub) => hub.applyMemoryForget(forgetInput(botA, "mem_missing")),
      "memory_not_found",
    );
    await expectMemoryError(
      stub,
      (hub) => hub.deleteMemory("mem_missing"),
      "memory_not_found",
    );
    expect(await suppressionRows(stub)).toEqual([]);

    const saved = await stub.applyMemorySave(
      saveInput(botA, "Owner keeps a wooden ruler.", { callId: "fail_save" }),
    );
    await stub.applyMemoryForget(
      forgetInput(botA, saved.memory.id, { callId: "fail_forget" }),
    );
    const before = await suppressionRows(stub, `bot:${botA}`);
    expect(before).toHaveLength(1);

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO memories
           (id, scope, bot_id, kind, text, canonical_text, created_at, updated_at)
         VALUES ('mem_sup_fail_dup', 'bot', ?, 'fact', 'Owner keeps a wooden ruler.', 'owner keeps a wooden ruler', 1, 1)`,
        botA,
      );
    });
    await expectMemoryError(
      stub,
      (hub) => hub.restoreMemory(saved.memory.id),
      "memory_duplicate",
    );
    expect(await suppressionRows(stub, `bot:${botA}`)).toEqual(before);
  });

  it("T18 lifts a suppression when the owner edits an active memory to that text", async () => {
    const stub = hubStub("suppress-t18");
    const botId = "bot_sup_t18";
    await stub.createBot({ id: botId, name: "Suppression T18" });
    const text = "The owner cycles on Sundays.";
    const saved = await stub.applyMemorySave(saveInput(botId, text, { callId: "t18_save" }));
    await stub.applyMemoryForget(forgetInput(botId, saved.memory.id, { callId: "t18_forget" }));
    const other = await stub.applyMemorySave(
      saveInput(botId, "The owner cycles on Mondays.", { callId: "t18_other", runId: "run_other" }),
    );
    expect(await suppressionRows(stub)).toHaveLength(1);

    await stub.updateMemory(other.memory.id, { text });
    expect(await suppressionRows(stub)).toEqual([]);
  });

  it("T19 lifts nothing when a deleted memory is edited", async () => {
    const stub = hubStub("suppress-t19");
    const botId = "bot_sup_t19";
    await stub.createBot({ id: botId, name: "Suppression T19" });
    const text = "The owner paints fences.";
    const saved = await stub.applyMemorySave(saveInput(botId, text, { callId: "t19_save" }));
    await stub.applyMemoryForget(forgetInput(botId, saved.memory.id, { callId: "t19_forget" }));
    const before = await suppressionRows(stub);
    expect(before).toHaveLength(1);

    await stub.updateMemory(saved.memory.id, { text });
    expect(await suppressionRows(stub)).toEqual(before);
  });

  it("T20 derives the digest from the stored key, the scope and the canonical text", async () => {
    const stub = hubStub("suppress-t20");
    const botId = "bot_sup_t20";
    await stub.createBot({ id: botId, name: "Suppression T20" });
    const text = "The owner collects stamps.";
    const saved = await stub.applyMemorySave(saveInput(botId, text, { callId: "t20_save" }));
    await stub.applyMemoryForget(forgetInput(botId, saved.memory.id, { callId: "t20_forget" }));

    const key = JSON.parse((await storedSuppressionKey(stub))!) as string;
    const expected = createHmac("sha256", Buffer.from(key, "hex"))
      .update(`bot:${botId}\0${normalizeCanonicalMemory(text)}`)
      .digest("hex");
    expect((await suppressionRows(stub)).map((row) => row.digest)).toEqual([expected]);
  });

  for (const path of ["owner create", "owner delete", "bot forget"] as const) {
    it(`T21 purges expired rows and receipts on ${path}`, async () => {
      const name = path.replace(" ", "_");
      const stub = hubStub(`suppress-t21-${name}`);
      const botId = `bot_sup_t21_${name}`;
      await stub.createBot({ id: botId, name: "Suppression T21" });
      const target = await stub.applyMemorySave(
        saveInput(botId, "The owner keeps bees.", { callId: "t21_target" }),
      );
      const old = Date.now() - (MEMORY_RETENTION_MS + 24 * 60 * 60 * 1000);
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO memories
             (id, scope, bot_id, kind, text, canonical_text, created_at, updated_at, deleted_at)
           VALUES ('mem_expired', 'bot', ?, 'fact', 'Expired note.', 'expired note', ?, ?, ?)`,
          botId,
          old,
          old,
          old,
        );
        state.storage.sql.exec(
          `INSERT INTO memory_tool_calls
             (call_id, run_id, bot_id, session_id, request_key, action, memory_id, outcome_text, created_at)
           VALUES ('call_expired', 'run_expired', ?, 'sess', 'Expired note.', 'saved', 'mem_expired', 'ok', ?)`,
          botId,
          old,
        );
      });

      if (path === "owner create") {
        await stub.createMemory({ scope: "bot", botId, kind: "fact", text: "A new note.", author: "owner" });
      } else if (path === "owner delete") {
        await stub.deleteMemory(target.memory.id);
      } else {
        await stub.applyMemoryForget(
          forgetInput(botId, target.memory.id, { callId: "t21_forget" }),
        );
      }

      expect(await stub.getMemory("mem_expired")).toBeNull();
      expect(
        await scalar(
          stub,
          "SELECT COUNT(*) AS value FROM memory_tool_calls WHERE call_id = ?",
          "call_expired",
        ),
      ).toBe(0);
    });
  }
});
