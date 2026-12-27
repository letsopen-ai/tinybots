import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type {
  ApiInboxPage,
  ApiOutputsResponse,
  ApiSendToWorkResult,
  ApiWorkControlResult,
  ApiWorkDetailResponse,
  ApiWorkListResponse,
} from "@tinybots/protocol";
import { api, get, inBot, setupBot } from "./deck-helpers";

describe("Work HTTP routes, Outputs endpoint, and Inbox secret requests", () => {
  it("lists, reads, controls, sends guidance to, and deletes Works over HTTP", async () => {
    const s = await setupBot("work-http", ["origin"]);
    const patchRes = await api(`/api/bots/${s.botId}`, { workEnabled: true }, "PATCH");
    expect(patchRes.status).toBe(200);

    const threadSession = await s.hub.createSession({
      botId: s.botId,
      title: "Work: Audit",
      kind: "work",
    });
    const now = Date.now();
    await runInDurableObject(s.raw, (_bot, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_work (
           id, title, brief, source, origin_session_id, thread_session_id,
           state, needs, when_done, executor, executor_locked, tool_rounds,
           chain_depth, created_at, started_at
         ) VALUES (?, ?, ?, 'chat', ?, ?, 'queued', NULL, 'continue', 'claude', 0, 4, 0, ?, ?)`,
        "work_http_1",
        "Audit billing flow",
        "Check every invoice handler for edge cases.",
        s.ids.origin!,
        threadSession.id,
        now - 20_000,
        now - 15_000,
      );
      state.storage.sql.exec(
        `INSERT INTO bot_work_jobs (
           call_id, work_id, run_id, agent_id, machine_id, cwd, state, started_at, ended_at
         ) VALUES ('call_lim', 'work_http_1', 'run_0', 'codex', 'mach_1', '/repo', 'limit_hit', ?, ?)`,
        now - 14_000,
        now - 10_000,
      );
    });

    const list = await get<ApiWorkListResponse>(`/api/bots/${s.botId}/works`);
    expect(list.works).toHaveLength(1);
    expect(list.works[0]).toMatchObject({
      id: "work_http_1",
      title: "Audit billing flow",
      state: "queued",
      executor: "claude",
      switchedFrom: "codex",
      toolRounds: 4,
    });

    const detail = await get<ApiWorkDetailResponse>(`/api/bots/${s.botId}/works/work_http_1`);
    expect(detail.work.id).toBe("work_http_1");
    expect(detail.work.switchedFrom).toBe("codex");
    expect(detail.jobs).toHaveLength(1);
    expect(detail.jobs[0]!.agentId).toBe("codex");
    expect(detail.messages).toEqual([]);

    const missing = await api(`/api/bots/${s.botId}/works/work_missing`);
    expect(missing.status).toBe(404);

    // Control: pause -> invalid action
    const pauseRes = await api(`/api/bots/${s.botId}/works/work_http_1/control`, { action: "pause" });
    expect(pauseRes.status).toBe(200);
    const paused = (await pauseRes.json()) as ApiWorkControlResult;
    expect(paused.ok).toBe(true);
    expect(paused.work?.state).toBe("paused");

    const badControl = await api(`/api/bots/${s.botId}/works/work_http_1/control`, {
      action: "explode",
    });
    expect(badControl.status).toBe(400);

    // Send guidance message
    const badMsg = await api(`/api/bots/${s.botId}/works/work_http_1/messages`, {
      text: "   ",
      mode: "next_step",
    });
    expect(badMsg.status).toBe(400);

    const badMode = await api(`/api/bots/${s.botId}/works/work_http_1/messages`, {
      text: "Focus on refunds",
      mode: "whenever",
    });
    expect(badMode.status).toBe(400);

    const msgRes = await api(`/api/bots/${s.botId}/works/work_http_1/messages`, {
      text: "Focus on refunds first.",
      mode: "next_step",
    });
    expect(msgRes.status).toBe(202);
    const sent = (await msgRes.json()) as ApiSendToWorkResult;
    expect(sent.ok).toBe(true);
    expect(sent.message?.text).toBe("Focus on refunds first.");
    expect(sent.message?.author).toBe("owner");

    const detailAfter = await get<ApiWorkDetailResponse>(`/api/bots/${s.botId}/works/work_http_1`);
    expect(detailAfter.messages.map((m) => m.text)).toContain("Focus on refunds first.");

    // Stop then delete
    const stopRes = await api(`/api/bots/${s.botId}/works/work_http_1/control`, { action: "stop" });
    expect(stopRes.status).toBe(200);

    const delRes = await api(`/api/bots/${s.botId}/works/work_http_1`, undefined, "DELETE");
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });

    const listAfter = await get<ApiWorkListResponse>(`/api/bots/${s.botId}/works`);
    expect(listAfter.works).toEqual([]);
  });

  it("returns recent artifacts and stored images metadata from GET /api/bots/:id/outputs", async () => {
    const s = await setupBot("outputs-http", ["design"]);
    await inBot(s.raw, (bot) => bot.ensureSession(s.botId, s.ids.design!, "design"));

    const now = Date.now();
    await runInDurableObject(s.raw, (_bot, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_artifacts (id, session_id, message_id, kind, title, content, byte_length, created_at)
         VALUES ('art_1', ?, 'msg_1', 'mermaid', 'System diagram', 'graph TD; A-->B;', 16, ?)`,
        s.ids.design!,
        now - 10_000,
      );
      state.storage.sql.exec(
        `INSERT INTO bot_images (id, session_id, run_id, message_id, call_id, mime_type, width, height, byte_length, caption, source_kind, source_label, data, created_at)
         VALUES ('img_1', ?, 'run_1', 'msg_2', 'call_1', 'image/png', 800, 600, 4, 'Home screenshot', 'computer', 'MacBook Pro', X'89504E47', ?)`,
        s.ids.design!,
        now - 5_000,
      );
      // Evicted image (data IS NULL) must be omitted.
      state.storage.sql.exec(
        `INSERT INTO bot_images (id, session_id, run_id, message_id, call_id, mime_type, width, height, byte_length, caption, source_kind, source_label, data, created_at)
         VALUES ('img_evicted', ?, 'run_1', 'msg_3', 'call_2', 'image/png', 800, 600, 0, 'Evicted', 'computer', 'MacBook Pro', NULL, ?)`,
        s.ids.design!,
        now - 1_000,
      );
    });

    const res = await get<ApiOutputsResponse>(`/api/bots/${s.botId}/outputs`);
    expect(res.items.map((item) => item.id)).toEqual(["img_1", "art_1"]);
    expect(res.items[0]).toMatchObject({
      type: "image",
      id: "img_1",
      sessionId: s.ids.design!,
      sessionTitle: "design",
      caption: "Home screenshot",
      sourceLabel: "MacBook Pro",
    });
    expect("data" in res.items[0]!).toBe(false);
    expect(res.items[1]).toMatchObject({
      type: "artifact",
      id: "art_1",
      kind: "mermaid",
      title: "System diagram",
      sessionTitle: "design",
    });
    expect("content" in res.items[1]!).toBe(false);
  });

  it("includes pending credential_requests in Inbox, inboxCounts, and clears on cancel", async () => {
    const s = await setupBot("inbox-secrets", ["work-origin"]);
    const workSession = await s.hub.createSession({
      botId: s.botId,
      title: "Background deploy",
      kind: "work",
    });

    const created = await s.hub.createSecretRequest({
      botId: s.botId,
      sessionId: workSession.id,
      runId: "run_secret_1",
      callId: "call_secret_1",
      routine: false,
      purpose: "Need your Linear API key to file the issue.",
      target: { kind: "template", id: "linear" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const inbox = await get<ApiInboxPage>(`/api/bots/${s.botId}/inbox`);
    expect(inbox.pending).toBe(1);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      type: "secret",
      id: created.request.id,
      botId: s.botId,
      sessionId: workSession.id,
      sessionTitle: "Background deploy",
    });
    if (inbox.items[0]?.type === "secret") {
      expect(inbox.items[0].request.target.label).toBe("Linear");
      expect(inbox.items[0].request.purpose).toContain("Linear API key");
    }

    // Cancel clears it from Inbox and drops pending count back to 0.
    const cancelRes = await api(`/api/secret-requests/${created.request.id}/cancel`, {}, "POST");
    expect(cancelRes.status).toBe(200);

    const inboxAfter = await get<ApiInboxPage>(`/api/bots/${s.botId}/inbox`);
    expect(inboxAfter.pending).toBe(0);
    expect(inboxAfter.items).toEqual([]);
  });
});
