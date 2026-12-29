import { DEFAULT_BOT_SOUL, type ApiHistory, type ApiLearnedPage } from "@tinybots/protocol";
import { describe, expect, it } from "vitest";
import { soulChangeText } from "../src/deck/soul";
import { api, get, inBot, setupBot, waitUntil, type Setup } from "./deck-helpers";

const receipts = async (s: Setup, session = "main") =>
  (await get<ApiHistory>(`/api/bots/${s.botId}/sessions/${s.ids[session]}/messages`)).soulReceipts;

async function ask(s: Setup, soul: string, id: string): Promise<string> {
  await inBot(s.raw, (b) =>
    b.scriptTurns([
      { kind: "toolCall", name: "soul_propose", args: { soul }, id },
      { kind: "text", text: "ok" },
    ]),
  );
  const runId = await s.send("main", "Please change how you work.");
  await waitUntil(async () => (await s.find(runId))?.state === "done");
  return runId;
}

describe("soul changes in a chat", () => {
  it("R1 keeps each change with its message, and marks an undone one", async () => {
    const s = await setupBot("soul-receipts", ["main", "other"]);
    expect(await receipts(s)).toEqual([]);
    await ask(s, `${DEFAULT_BOT_SOUL}\n\n## Emoji\nNone.`, "c1");
    await ask(s, `${DEFAULT_BOT_SOUL}\n\n## Emoji\nNone.\n\n## Dates\nUse ISO dates.`, "c2");
    const { messages } = await get<ApiHistory>(
      `/api/bots/${s.botId}/sessions/${s.ids.main}/messages`,
    );
    const asked = messages.filter((message) => message.role === "user").map((message) => message.id);
    const [first, second] = (await receipts(s))!;
    expect(first).toMatchObject({ messageId: asked[0], soulVersion: 2, undone: false });
    expect(second).toMatchObject({ messageId: asked[1], soulVersion: 3, undone: false });
    expect([first!.text, second!.text]).toEqual(["None.", "Use ISO dates."]);
    expect(second!.at).toBeGreaterThanOrEqual(first!.at);
    // The texts stay in the history. This list is sent with every chat.
    expect(JSON.stringify(first)).not.toContain("Purpose");
    expect(await receipts(s, "other")).toEqual([]);

    const { items } = await get<ApiLearnedPage>(`/api/bots/${s.botId}/learned`);
    expect(items.map((item) => item.id)).toContain(second!.changeId);
    const undo = await api(`/api/bots/${s.botId}/soul-changes/${second!.changeId}/undo`, {});
    expect(undo.status).toBe(200);
    expect((await receipts(s))!.map((receipt) => receipt.undone)).toEqual([false, true]);
  });

  it("R2 describes a change by its words, or by its heading when only that is new", () => {
    expect(soulChangeText("## A\nx", "## A\nx\n\n## B\ny")).toBe("y");
    expect(soulChangeText("## A\nx", "## B\nx")).toBe("B");
    expect(soulChangeText("## A\nx\n\n## B\ny", "## A\nx")).toBe("No longer: B");
  });

  it("R3 has nothing for a refused change or for the owner's own edit", async () => {
    const s = await setupBot("soul-receipts-none");
    await s.hub.updateBot(s.botId, { soul: "Be odd.", soulLocks: [""] });
    await ask(s, "Be normal.", "c1");
    expect((await s.hub.getBot(s.botId))!.soul).toBe("Be odd.");
    expect(await receipts(s)).toEqual([]);
  });
});
