import { describe, expect, it } from "vitest";
import { env, createExecutionContext, runInDurableObject } from "cloudflare:test";
import type {
  ApiAttachment,
  ApiEvent,
  ApiHistory,
  ApiInterruptQueueResult,
  ApiQueuedMessage,
  ApiSendMessageResult,
  ApiSendMode,
  ApiSendResult,
} from "@tinybots/protocol";
import {
  MAX_ATTACHMENTS_PER_BOT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  attachmentIdsFromInput,
} from "@tinybots/protocol";
import { handleApi } from "../src/api/index";
import type { BotDO } from "../src/bot-do";
import type { Env } from "../src/env";
import worker from "../src/index";
import {
  buildAttachmentPrompt,
  validateAttachmentUpload,
} from "../src/bot/attachments";
import { hubStub } from "./helpers";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l8K0WQAAAABJRU5ErkJggg==";

function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size + "ftyp"
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // "isom"
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, // "isommp41"
]);
const MOV_LEGACY_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76, // size + "moov"
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
]);
const WEBM_BYTES = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01,
]);
const MP4_B64 = bytesToB64(MP4_BYTES);
const MOV_LEGACY_B64 = bytesToB64(MOV_LEGACY_BYTES);
const WEBM_B64 = bytesToB64(WEBM_BYTES);

function b64(text: string): string {
  return btoa(text);
}

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  setModelImageSupportForTests(value: boolean | null): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
    attachmentIds?: string[];
    reuseAttachmentMessageId?: string;
    clientId?: string;
    timeZone?: string;
    mode?: ApiSendMode;
  }): Promise<ApiSendMessageResult>;
  removeQueuedMessage(
    botId: string,
    sessionId: string,
    id: string,
  ): Promise<{ removed: boolean; queuedMessages: ApiQueuedMessage[] }>;
  clearQueuedMessages(
    botId: string,
    sessionId: string,
  ): Promise<{ cleared: number; queuedMessages: ApiQueuedMessage[] }>;
  dispatchQueuedMessage(
    botId: string,
    sessionId: string,
    sessionTitle: string,
    id: string,
  ): Promise<ApiSendResult>;
  interruptQueuedMessages(
    botId: string,
    sessionId: string,
    sessionTitle: string,
  ): Promise<ApiInterruptQueueResult>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
  deleteSession(botId: string, sessionId: string): Promise<void>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  stub: BotRpc;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  return handleApi(request, env, createExecutionContext(), { deviceId: "dev_att" });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function setup(name: string, options: { visual?: boolean } = {}): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_att_${name}`;
  const sessionId = `sess_att_${name}`;
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Cloudflare AI Gateway",
    configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name: "Sunny",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
  await runInDurableObject(stub as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Chat");
    await bot.setModelImageSupportForTests(options.visual === false ? false : true);
  });
  return { hub, botId, sessionId, stub };
}

async function upload(
  setup: Setup,
  input: {
    name: string;
    mimeType: string;
    kind: string;
    data: string;
    sessionId?: string;
  },
): Promise<{ status: number; body: { attachment?: ApiAttachment; error?: { message: string } } }> {
  const response = await api(`/api/bots/${setup.botId}/attachments`, {
    method: "POST",
    body: JSON.stringify({
      sessionId: setup.sessionId,
      ...input,
    }),
  });
  return { status: response.status, body: await json(response) };
}

async function events(s: Setup): Promise<ApiEvent[]> {
  return s.stub.listEvents(s.botId, 0);
}

async function history(s: Setup): Promise<ApiHistory> {
  return s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
}

describe("owner attachment validation", () => {
  it("accepts raster images and safe files, rejects active web content and executables", () => {
    const png = validateAttachmentUpload({
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
      data: PNG_1X1,
    });
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png).toMatchObject({ mimeType: "image/png", width: 1, height: 1, size: 70 });
    }

    const svg = validateAttachmentUpload({
      name: "x.svg",
      mimeType: "image/svg+xml",
      kind: "image",
      data: b64('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    });
    expect(svg.ok).toBe(false);

    const html = validateAttachmentUpload({
      name: "x.html",
      mimeType: "text/html",
      kind: "file",
      data: b64("<h1>hi</h1>"),
    });
    expect(html.ok).toBe(false);

    const disguisedHtml = validateAttachmentUpload({
      name: "x.txt",
      mimeType: "text/plain",
      kind: "file",
      data: b64("<!doctype html><script>alert(1)</script>"),
    });
    expect(disguisedHtml.ok).toBe(false);

    const script = validateAttachmentUpload({
      name: "x.js",
      mimeType: "text/javascript",
      kind: "file",
      data: b64("console.log(1)"),
    });
    expect(script.ok).toBe(false);

    const exe = validateAttachmentUpload({
      name: "renamed.txt",
      mimeType: "text/plain",
      kind: "file",
      data: b64("MZ\u0090\u0000\u0003\u0000"),
    });
    expect(exe.ok).toBe(false);

    const txt = validateAttachmentUpload({
      name: "notes.txt",
      mimeType: "text/plain",
      kind: "file",
      data: b64("hello notes"),
    });
    expect(txt.ok).toBe(true);
    if (txt.ok) expect(txt.mimeType).toBe("text/plain");

    const tooBig = validateAttachmentUpload(
      { name: "big.txt", mimeType: "text/plain", kind: "file", data: b64("a".repeat(32)) },
      { maxBytes: 16 },
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.status).toBe(413);

    const badKind = validateAttachmentUpload({
      name: "clip.mp4",
      mimeType: "video/mp4",
      kind: "audio",
      data: MP4_B64,
    });
    expect(badKind).toEqual({ ok: false, error: "kind must be 'image', 'file' or 'video'." });
  });

  it("validates video attachments by MIME type, container magic bytes, size, and safety", () => {
    const mp4 = validateAttachmentUpload({
      name: "clip.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: MP4_B64,
    });
    expect(mp4.ok).toBe(true);
    if (mp4.ok) {
      expect(mp4).toMatchObject({
        name: "clip.mp4",
        mimeType: "video/mp4",
        kind: "video",
        size: MP4_BYTES.length,
      });
    }

    const mov = validateAttachmentUpload({
      name: "clip.mov",
      mimeType: "video/quicktime",
      kind: "video",
      data: MOV_LEGACY_B64,
    });
    expect(mov.ok).toBe(true);
    if (mov.ok) expect(mov).toMatchObject({ kind: "video", mimeType: "video/quicktime" });

    const webm = validateAttachmentUpload({
      name: "clip.webm",
      mimeType: "video/webm",
      kind: "video",
      data: WEBM_B64,
    });
    expect(webm.ok).toBe(true);
    if (webm.ok) expect(webm).toMatchObject({ kind: "video", mimeType: "video/webm" });

    const unsupported = validateAttachmentUpload({
      name: "clip.avi",
      mimeType: "video/x-msvideo",
      kind: "video",
      data: MP4_B64,
    });
    expect(unsupported).toEqual({
      ok: false,
      error: "Only MP4, MOV, WebM, M4V and 3GP videos are accepted.",
    });

    const webmWithMp4 = validateAttachmentUpload({
      name: "fake.webm",
      mimeType: "video/webm",
      kind: "video",
      data: MP4_B64,
    });
    expect(webmWithMp4).toEqual({ ok: false, error: "The video type does not match its bytes." });

    const mp4WithWebm = validateAttachmentUpload({
      name: "fake.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: WEBM_B64,
    });
    expect(mp4WithWebm).toEqual({ ok: false, error: "The video type does not match its bytes." });

    const mp4WithLegacyQuicktime = validateAttachmentUpload({
      name: "legacy.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: MOV_LEGACY_B64,
    });
    expect(mp4WithLegacyQuicktime).toEqual({
      ok: false,
      error: "The video type does not match its bytes.",
    });

    const invalidBase64 = validateAttachmentUpload({
      name: "bad.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: "not-valid-base64!!!",
    });
    expect(invalidBase64).toEqual({ ok: false, error: "The attachment data is not valid base64." });

    const empty = validateAttachmentUpload({
      name: "empty.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: "",
    });
    expect(empty.ok).toBe(false);

    const tooLarge = validateAttachmentUpload(
      { name: "big.mp4", mimeType: "video/mp4", kind: "video", data: MP4_B64 },
      { maxBytes: 8 },
    );
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.status).toBe(413);
  });

  it("builds bounded model context and only includes images for vision models", () => {
    const bytes = new TextEncoder().encode("x".repeat(40 * 1024));
    const meta: ApiAttachment = {
      id: "att_1",
      name: "big.txt",
      mimeType: "text/plain",
      size: bytes.length,
      kind: "file",
      createdAt: 1,
    };
    const prompt = buildAttachmentPrompt([{ ...meta, bytes }], { supportsImages: true });
    expect(prompt.text).toContain("big.txt");
    expect(prompt.text).toContain("truncated");
    expect(prompt.text.length).toBeLessThan(40 * 1024);
    const imageMeta: ApiAttachment = {
      id: "att_img",
      name: "photo.png",
      mimeType: "image/png",
      size: 70,
      kind: "image",
      width: 1,
      height: 1,
      createdAt: 2,
    };
    const pngBytes = Uint8Array.from(atob(PNG_1X1), (char) => char.charCodeAt(0));
    const vision = buildAttachmentPrompt([{ ...imageMeta, bytes: pngBytes }], {
      supportsImages: true,
    });
    expect(vision.images).toHaveLength(1);
    expect(vision.images[0]?.mimeType).toBe("image/png");
    const noVision = buildAttachmentPrompt([{ ...imageMeta, bytes: pngBytes }], {
      supportsImages: false,
    });
    expect(noVision.images).toHaveLength(0);
    expect(noVision.text).toContain("cannot view images");

    const videoMeta: ApiAttachment = {
      id: "att_vid",
      name: "demo.mp4",
      mimeType: "video/mp4",
      size: MP4_BYTES.length,
      kind: "video",
      createdAt: 3,
    };
    const videoPrompt = buildAttachmentPrompt([{ ...videoMeta, bytes: MP4_BYTES }], {
      supportsImages: true,
    });
    expect(videoPrompt.images).toEqual([]);
    expect(videoPrompt.text).toContain('VIDEO "demo.mp4"');
    expect(videoPrompt.text).toContain("type=video/mp4");
    expect(videoPrompt.text).toContain("Video file: its bytes are not included in the prompt.");
    expect(videoPrompt.text).not.toContain("ftypisom");
    expect(MAX_ATTACHMENT_BYTES).toBe(6 * 1024 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBeLessThan(8 * 1024 * 1024);
    expect(MAX_ATTACHMENTS_TOTAL_BYTES).toBe(24 * 1024 * 1024);
    expect(attachmentIdsFromInput(Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => `a${i}`)).ok).toBe(false);
  });
});

describe("owner attachment route authentication", () => {
  it("refuses upload and download without the signed-in device cookie", async () => {
    const testEnv = { ...env, PUBLIC_HOST: "tinybot.test" } as unknown as Env;
    const execution = createExecutionContext();
    for (const request of [
      new Request("https://tinybot.test/api/bots/bot_x/attachments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "photo.png",
          mimeType: "image/png",
          kind: "image",
          data: PNG_1X1,
        }),
      }),
      new Request("https://tinybot.test/api/bots/bot_x/attachments/att_x", {
        method: "GET",
      }),
    ]) {
      const response = await worker.fetch!(
        request as unknown as Parameters<NonNullable<typeof worker.fetch>>[0],
        testEnv,
        execution,
      );
      expect(response.status).toBe(401);
    }
  });
});

describe("BotDO owner attachments end to end", () => {
  it("uploads via the authenticated route, persists metadata, serves safely, and feeds the model", async () => {
    const s = await setup("model");
    await s.stub.scriptTurns([{ kind: "echoLastUser" }]);

    const pngUpload = await upload(s, {
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
      data: PNG_1X1,
    });
    expect(pngUpload.status).toBe(201);
    const png = pngUpload.body.attachment!;
    expect(png).toMatchObject({
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
      width: 1,
      height: 1,
    });
    expect(JSON.stringify(png)).not.toContain("base64");
    expect(png).not.toHaveProperty("data");

    const txtUpload = await upload(s, {
      name: "notes.txt",
      mimeType: "text/plain",
      kind: "file",
      data: b64("SECRET_NOTE_CONTENT"),
    });
    expect(txtUpload.status).toBe(201);
    const txt = txtUpload.body.attachment!;

    const sent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Please review",
      attachmentIds: [png.id, txt.id],
      clientId: "att-msg-1",
    });
    expect(sent.accepted && !sent.queued).toBe(true);
    if (!sent.accepted || sent.queued) return;
    expect(sent.message.attachments?.map((item) => item.id)).toEqual([png.id, txt.id]);
    expect(JSON.stringify(sent.message)).not.toContain("U0VDUkVU");

    await waitUntil(async () =>
      (await events(s)).some((event) => event.type === "run.finished" && event.status === "done"),
    );
    const h = await history(s);
    expect(h.messages[0]?.text).toBe("Please review");
    expect(h.messages[0]?.attachments?.map((item) => item.name)).toEqual([
      "photo.png",
      "notes.txt",
    ]);
    expect(JSON.stringify(h)).not.toContain(PNG_1X1);
    const reply = h.messages[1]?.text ?? "";
    expect(reply).toContain("Please review");
    expect(reply).toContain("SECRET_NOTE_CONTENT");
    expect(reply).toContain("notes.txt");
    expect(reply).toContain("[image image/png]");

    // Serving: images inline + sandboxed; generic files forced to download bytes.
    const imageResponse = await api(`/api/bots/${s.botId}/attachments/${png.id}`);
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("content-type")).toBe("image/png");
    expect(imageResponse.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(imageResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(imageResponse.headers.get("content-security-policy")).toContain("sandbox");
    const imageBytes = new Uint8Array(await imageResponse.arrayBuffer());
    expect(Buffer.from(imageBytes).toString("base64")).toBe(PNG_1X1);

    const fileResponse = await api(`/api/bots/${s.botId}/attachments/${txt.id}`);
    expect(fileResponse.status).toBe(200);
    expect(fileResponse.headers.get("content-type")).toBe("application/octet-stream");
    expect(fileResponse.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(fileResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await fileResponse.text()).toBe("SECRET_NOTE_CONTENT");

    // The same attachment cannot be bound again.
    const rebound = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Again",
      attachmentIds: [png.id],
      clientId: "att-msg-2",
    });
    expect(rebound.accepted).toBe(false);
    if (!rebound.accepted) expect(rebound.blocked.reason).toBe("invalid_request");

    // Idempotent retry returns the already-bound message and attachments.
    const retried = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Please review",
      attachmentIds: [png.id, txt.id],
      clientId: "att-msg-1",
    });
    expect(retried.accepted).toBe(true);
    if (retried.accepted && !retried.queued) {
      expect(retried.message.id).toBe("att-msg-1");
      expect(retried.message.attachments?.map((item) => item.id)).toEqual([png.id, txt.id]);
    }
  });

  it("retries attachment-only messages by cloning bound attachments for the new run", async () => {
    const s = await setup("reuse");
    await s.stub.scriptTurns([
      { kind: "error", message: "first attempt failed" },
      { kind: "echoLastUser" },
    ]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const txt = (
      await upload(s, {
        name: "notes.txt",
        mimeType: "text/plain",
        kind: "file",
        data: b64("SECRET_REUSE_CONTENT"),
      })
    ).body.attachment!;

    const first = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id, txt.id],
      clientId: "reuse-old",
    });
    expect(first.accepted && !first.queued).toBe(true);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) => event.type === "run.finished" && event.status === "failed",
      ),
    );
    const afterFirst = await history(s);
    const oldMessage = afterFirst.messages.find((message) => message.id === "reuse-old");
    expect(oldMessage?.outcome?.status).toBe("failed");
    expect(oldMessage?.attachments?.map((item) => item.id)).toEqual([png.id, txt.id]);

    const retryResponse = await api(
      `/api/bots/${s.botId}/sessions/${s.sessionId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          text: "",
          reuseAttachmentMessageId: "reuse-old",
          clientId: "reuse-new",
        }),
      },
    );
    expect(retryResponse.status).toBe(202);
    const retried = await json<ApiSendMessageResult>(retryResponse);
    expect(retried.accepted && !retried.queued).toBe(true);
    if (!retried.accepted || retried.queued) return;
    expect(retried.message.id).toBe("reuse-new");
    expect(retried.message.text).toBe("");
    const cloned = retried.message.attachments ?? [];
    expect(cloned).toHaveLength(2);
    expect(cloned.map((item) => item.name)).toEqual(["photo.png", "notes.txt"]);
    expect(cloned.map((item) => item.kind)).toEqual(["image", "file"]);
    expect(cloned[0]).toMatchObject({
      mimeType: "image/png",
      width: 1,
      height: 1,
      size: png.size,
    });
    expect(cloned[1]).toMatchObject({ mimeType: "text/plain", size: txt.size });
    for (const item of cloned) {
      expect(item.id).toMatch(/^att_/);
      expect([png.id, txt.id]).not.toContain(item.id);
    }
    const clonedIds = cloned.map((item) => item.id);

    await waitUntil(async () => {
      const finished = (await events(s)).filter((event) => event.type === "run.finished");
      return finished.length === 2 && finished.at(-1)?.status === "done";
    });
    const afterRetry = await history(s);
    expect(
      afterRetry.messages.find((message) => message.id === "reuse-old")?.attachments?.map(
        (item) => item.id,
      ),
    ).toEqual([png.id, txt.id]);
    expect(
      afterRetry.messages.find((message) => message.id === "reuse-new")?.attachments?.map(
        (item) => item.id,
      ),
    ).toEqual(clonedIds);
    const reply = afterRetry.messages.at(-1)?.text ?? "";
    expect(reply).toContain("SECRET_REUSE_CONTENT");
    expect(reply).toContain("notes.txt");
    expect(reply).toContain("[image image/png]");
    expect(await (await api(`/api/bots/${s.botId}/attachments/${txt.id}`)).text()).toBe(
      "SECRET_REUSE_CONTENT",
    );
    expect(await (await api(`/api/bots/${s.botId}/attachments/${clonedIds[1]}`)).text()).toBe(
      "SECRET_REUSE_CONTENT",
    );

    const idempotent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "reuse-old",
      clientId: "reuse-new",
    });
    expect(idempotent.accepted && !idempotent.queued).toBe(true);
    if (idempotent.accepted && !idempotent.queued) {
      expect(idempotent.message.id).toBe("reuse-new");
      expect(idempotent.message.attachments?.map((item) => item.id)).toEqual(clonedIds);
    }
    const attachmentCount = await runInDurableObject(
      s.stub as never,
      async (_bot, state) =>
        state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM bot_attachments")
          .toArray()[0]?.count ?? 0,
    );
    expect(attachmentCount).toBe(4);
  });

  it("rejects invalid attachment reuse sources and combinations", async () => {
    const s = await setup("reuse-invalid");
    await s.stub.scriptTurns([
      { kind: "echoLastUser" },
      { kind: "text", text: "Text only done." },
    ]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const withAttachment = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      clientId: "reuse-source",
    });
    expect(withAttachment.accepted && !withAttachment.queued).toBe(true);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) => event.type === "run.finished" && event.status === "done",
      ),
    );
    const textOnly = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "No files",
      clientId: "text-source",
    });
    expect(textOnly.accepted && !textOnly.queued).toBe(true);
    await waitUntil(
      async () =>
        (await events(s)).filter(
          (event) => event.type === "run.finished" && event.status === "done",
        ).length === 2,
    );

    const expectInvalid = (result: ApiSendMessageResult) => {
      expect(result.accepted).toBe(false);
      if (!result.accepted) expect(result.blocked.reason).toBe("invalid_request");
    };

    expectInvalid(
      await s.stub.sendMessage({
        botId: s.botId,
        sessionId: s.sessionId,
        sessionTitle: "Chat",
        text: "",
        reuseAttachmentMessageId: "reuse-source",
        attachmentIds: [png.id],
        clientId: "reuse-combo",
      }),
    );
    expectInvalid(
      await s.stub.sendMessage({
        botId: s.botId,
        sessionId: s.sessionId,
        sessionTitle: "Chat",
        text: "",
        reuseAttachmentMessageId: "missing-message",
        clientId: "reuse-unknown",
      }),
    );
    expectInvalid(
      await s.stub.sendMessage({
        botId: s.botId,
        sessionId: s.sessionId,
        sessionTitle: "Chat",
        text: "",
        reuseAttachmentMessageId: "text-source",
        clientId: "reuse-no-attachments",
      }),
    );

    const otherSessionId = "sess_reuse_other";
    await s.hub.createSession({ id: otherSessionId, botId: s.botId, title: "Other" });
    expectInvalid(
      await s.stub.sendMessage({
        botId: s.botId,
        sessionId: otherSessionId,
        sessionTitle: "Other",
        text: "",
        reuseAttachmentMessageId: "reuse-source",
        clientId: "reuse-cross-session",
      }),
    );

    const invalidType = await api(
      `/api/bots/${s.botId}/sessions/${s.sessionId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ text: "Hello", reuseAttachmentMessageId: 42 }),
      },
    );
    expect(invalidType.status).toBe(400);
    const invalidBody = await json<ApiSendMessageResult>(invalidType);
    expectInvalid(invalidBody);
  });

  it("refuses reuse when cloning would exceed attachment counts or storage", async () => {
    const s = await setup("reuse-limits");
    await s.stub.scriptTurns([{ kind: "echoLastUser" }]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const first = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      clientId: "limits-source",
    });
    expect(first.accepted && !first.queued).toBe(true);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) => event.type === "run.finished" && event.status === "done",
      ),
    );

    await runInDurableObject(s.stub as never, async (_bot, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_attachments
           (id, session_id, message_id, queued_id, name, mime_type, kind, size,
            width, height, data, created_at, expires_at)
         VALUES ('att_cap_filler', ?, NULL, NULL, 'filler.bin', 'application/octet-stream',
                 'file', ?, NULL, NULL, ?, ?, NULL)`,
        s.sessionId,
        MAX_ATTACHMENTS_PER_BOT_BYTES,
        new Uint8Array([1]),
        Date.now(),
      );
    });
    const capped = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "limits-source",
      clientId: "limits-cap",
    });
    expect(capped.accepted).toBe(false);
    if (!capped.accepted) {
      expect(capped.blocked.reason).toBe("invalid_request");
      expect(capped.blocked.message).toContain("storage limit");
    }

    await runInDurableObject(s.stub as never, async (_bot, state) => {
      state.storage.sql.exec("DELETE FROM bot_attachments WHERE id = 'att_cap_filler'");
      state.storage.sql.exec(
        `INSERT INTO bot_messages
           (id, session_id, role, text, rich_json, outcome_json, run_id, created_at)
         VALUES ('limits-big', ?, 'user', '', NULL, NULL, NULL, ?)`,
        s.sessionId,
        Date.now(),
      );
      state.storage.sql.exec(
        `INSERT INTO bot_attachments
           (id, session_id, message_id, queued_id, name, mime_type, kind, size,
            width, height, data, created_at, expires_at)
         VALUES ('att_big_source', ?, 'limits-big', NULL, 'big.bin', 'application/octet-stream',
                 'file', ?, NULL, NULL, ?, ?, NULL)`,
        s.sessionId,
        MAX_ATTACHMENTS_TOTAL_BYTES + 1,
        new Uint8Array([1]),
        Date.now(),
      );
    });
    const tooBig = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "limits-big",
      clientId: "limits-total",
    });
    expect(tooBig.accepted).toBe(false);
    if (!tooBig.accepted) expect(tooBig.blocked.reason).toBe("invalid_request");

    await runInDurableObject(s.stub as never, async (_bot, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_messages
           (id, session_id, role, text, rich_json, outcome_json, run_id, created_at)
         VALUES ('limits-many', ?, 'user', '', NULL, NULL, NULL, ?)`,
        s.sessionId,
        Date.now(),
      );
      for (let index = 0; index < MAX_ATTACHMENTS_PER_MESSAGE + 1; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO bot_attachments
             (id, session_id, message_id, queued_id, name, mime_type, kind, size,
              width, height, data, created_at, expires_at)
           VALUES (?, ?, 'limits-many', NULL, ?, 'text/plain', 'file', 1,
                   NULL, NULL, ?, ?, NULL)`,
          `att_many_${index}`,
          s.sessionId,
          `many-${index}.txt`,
          new Uint8Array([1]),
          Date.now(),
        );
      }
    });
    const tooMany = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "limits-many",
      clientId: "limits-many-id",
    });
    expect(tooMany.accepted).toBe(false);
    if (!tooMany.accepted) expect(tooMany.blocked.reason).toBe("invalid_request");
  });

  it("clones attachments for queued retries and still dispatches them", async () => {
    const s = await setup("reuse-queue");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_reuse_q_1" },
      { kind: "text", text: "First answer." },
      { kind: "text", text: "Second answer." },
    ]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const first = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      clientId: "reuse-queue-old",
    });
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    const queued = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "reuse-queue-old",
      mode: "queue",
      clientId: "reuse-queue-new",
    });
    expect(queued.accepted && queued.queued).toBe(true);
    if (!queued.accepted || !queued.queued) return;
    const clone = queued.queuedMessage.attachments?.[0];
    expect(clone).toBeTruthy();
    expect(clone!.id).not.toBe(png.id);
    expect(clone!.name).toBe("photo.png");

    const queuedAgain = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "reuse-queue-old",
      mode: "queue",
      clientId: "reuse-queue-new",
    });
    expect(queuedAgain.accepted && queuedAgain.queued).toBe(true);
    if (queuedAgain.accepted && queuedAgain.queued) {
      expect(queuedAgain.queuedMessage.attachments?.[0]?.id).toBe(clone!.id);
    }

    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(
      async () =>
        (await events(s)).filter(
          (event) => event.type === "run.finished" && event.status === "done",
        ).length === 2,
      10_000,
    );
    const after = await history(s);
    expect(after.queuedMessages).toEqual([]);
    expect(
      after.messages.find((message) => message.id === "reuse-queue-old")?.attachments?.map(
        (item) => item.id,
      ),
    ).toEqual([png.id]);
    expect(
      after.messages.find((message) => message.id === "reuse-queue-new")?.attachments?.map(
        (item) => item.id,
      ),
    ).toEqual([clone!.id]);
    expect((await api(`/api/bots/${s.botId}/attachments/${clone!.id}`)).status).toBe(200);
  });

  it("supports attachment-only messages, rejects cross-bot access, and enforces counts", async () => {
    const a = await setup("only-a");
    const b = await setup("only-b");
    await a.stub.scriptTurns([{ kind: "echoLastUser" }, { kind: "echoLastUser" }]);
    const uploadA = await upload(a, {
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
      data: PNG_1X1,
    });
    expect(uploadA.status).toBe(201);
    const png = uploadA.body.attachment!;

    // Another bot cannot read or bind bot A's attachment.
    const crossRead = await api(`/api/bots/${b.botId}/attachments/${png.id}`);
    expect(crossRead.status).toBe(404);
    const crossSend = await b.stub.sendMessage({
      botId: b.botId,
      sessionId: b.sessionId,
      sessionTitle: "Chat",
      text: "Steal",
      attachmentIds: [png.id],
    });
    expect(crossSend.accepted).toBe(false);
    if (!crossSend.accepted) expect(crossSend.blocked.reason).toBe("invalid_request");

    const only = await a.stub.sendMessage({
      botId: a.botId,
      sessionId: a.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      clientId: "att-only-1",
    });
    expect(only.accepted && !only.queued).toBe(true);
    if (only.accepted && !only.queued) expect(only.message.text).toBe("");
    await waitUntil(async () =>
      (await events(a)).some((event) => event.type === "run.finished" && event.status === "done"),
    );
    const h = await history(a);
    expect(h.messages[0]?.text).toBe("");
    expect(h.messages[0]?.attachments?.[0]?.id).toBe(png.id);
    expect(h.messages[1]?.text).toContain("The owner attached these files");

    // Oversized counts and unsafe uploads are refused by the route too.
    const tooMany = await a.stub.sendMessage({
      botId: a.botId,
      sessionId: a.sessionId,
      sessionTitle: "Chat",
      text: "Too many",
      attachmentIds: Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => `att_${i}`),
    });
    expect(tooMany.accepted).toBe(false);

    const html = await upload(a, {
      name: "evil.html",
      mimeType: "text/html",
      kind: "file",
      data: b64("<h1>no</h1>"),
    });
    expect(html.status).toBe(400);
    const wrongSession = await api(`/api/bots/${a.botId}/attachments`, {
      method: "POST",
      body: JSON.stringify({
        sessionId: b.sessionId,
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      }),
    });
    expect(wrongSession.status).toBe(404);

    // Headless model: images are described honestly instead of attached.
    const noVision = await setup("no-vision", { visual: false });
    await noVision.stub.scriptTurns([{ kind: "echoLastUser" }]);
    const nvUpload = await upload(noVision, {
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
      data: PNG_1X1,
    });
    const nv = await noVision.stub.sendMessage({
      botId: noVision.botId,
      sessionId: noVision.sessionId,
      sessionTitle: "Chat",
      text: "Look",
      attachmentIds: [nvUpload.body.attachment!.id],
    });
    expect(nv.accepted).toBe(true);
    await waitUntil(async () =>
      (await events(noVision)).some(
        (event) => event.type === "run.finished" && event.status === "done",
      ),
    );
    const nvHistory = await history(noVision);
    expect(nvHistory.messages[1]?.text).toContain("cannot view images");
    expect(nvHistory.messages[1]?.text).toContain("photo.png");
  });

  it("preserves queued attachments, cleans removed queue items, and deletes attachments with the chat", async () => {
    const s = await setup("queue");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_att_1" },
      { kind: "text", text: "Answer 1." },
      { kind: "text", text: "Answer 2." },
    ]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const removedFile = (
      await upload(s, {
        name: "remove.txt",
        mimeType: "text/plain",
        kind: "file",
        data: b64("remove me"),
      })
    ).body.attachment!;

    const first = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "First task",
    });
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    const queued = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      mode: "queue",
      clientId: "q_att_1",
    });
    expect(queued.accepted && queued.queued).toBe(true);
    if (queued.accepted && queued.queued) {
      expect(queued.queuedMessage.attachments?.map((item) => item.id)).toEqual([png.id]);
    }
    const removeQueued = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Remove me",
      attachmentIds: [removedFile.id],
      mode: "queue",
      clientId: "q_att_2",
    });
    expect(removeQueued.accepted && removeQueued.queued).toBe(true);
    const before = await history(s);
    expect(before.queuedMessages?.map((item) => item.attachments?.length ?? 0)).toEqual([1, 1]);

    const removed = await s.stub.removeQueuedMessage(s.botId, s.sessionId, "q_att_2");
    expect(removed.removed).toBe(true);
    const gone = await api(`/api/bots/${s.botId}/attachments/${removedFile.id}`);
    expect(gone.status).toBe(404);

    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(
      async () =>
        (await events(s)).filter(
          (event) => event.type === "run.finished" && event.status === "done",
        ).length === 2,
      10_000,
    );
    const after = await history(s);
    expect(after.queuedMessages).toEqual([]);
    const drained = after.messages.find(
      (message) => message.role === "user" && message.attachments?.[0]?.id === png.id,
    );
    expect(drained?.text).toBe("");
    expect(await api(`/api/bots/${s.botId}/attachments/${png.id}`)).toHaveProperty("status", 200);

    await s.stub.deleteSession(s.botId, s.sessionId);
    expect((await api(`/api/bots/${s.botId}/attachments/${png.id}`)).status).toBe(404);
  });

  it("flushes queued attachments with interrupt-all and binds each to its own message", async () => {
    const s = await setup("batch");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_att_batch_1" },
      { kind: "echoLastUser" },
    ]);
    const png = (
      await upload(s, {
        name: "photo.png",
        mimeType: "image/png",
        kind: "image",
        data: PNG_1X1,
      })
    ).body.attachment!;
    const note = (
      await upload(s, {
        name: "note.txt",
        mimeType: "text/plain",
        kind: "file",
        data: b64("batch note marker"),
      })
    ).body.attachment!;

    const first = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "First task",
    });
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    const q1 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      attachmentIds: [png.id],
      mode: "queue",
      clientId: "q_batch_1",
    });
    const q2 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Second queued text",
      attachmentIds: [note.id],
      mode: "queue",
      clientId: "q_batch_2",
    });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);

    const flushed = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    expect(flushed.accepted).toBe(true);
    if (!flushed.accepted) return;
    expect(flushed.messages.map((message) => message.id)).toEqual(["q_batch_1", "q_batch_2"]);
    expect(flushed.messages.map((message) => message.attachments?.map((item) => item.id))).toEqual([
      [png.id],
      [note.id],
    ]);
    expect(flushed.messages[0]?.text).toBe("");
    expect(flushed.messages[1]?.text).toBe("Second queued text");

    await waitUntil(
      async () =>
        (await events(s)).some(
          (event) => event.type === "run.finished" && event.status === "done",
        ),
      10_000,
    );
    const after = await history(s);
    expect(after.queuedMessages).toEqual([]);
    const storedFirst = after.messages.find((message) => message.id === "q_batch_1");
    const storedSecond = after.messages.find((message) => message.id === "q_batch_2");
    expect(storedFirst?.text).toBe("");
    expect(storedFirst?.attachments?.map((item) => item.id)).toEqual([png.id]);
    expect(storedSecond?.text).toBe("Second queued text");
    expect(storedSecond?.attachments?.map((item) => item.id)).toEqual([note.id]);
    const reply = after.messages.find((message) => message.role === "assistant");
    expect(reply?.text).toContain("photo.png");
    expect(reply?.text).toContain("note.txt");
    expect(reply?.text).toContain("batch note marker");
    expect((await api(`/api/bots/${s.botId}/attachments/${png.id}`)).status).toBe(200);
    expect((await api(`/api/bots/${s.botId}/attachments/${note.id}`)).status).toBe(200);
  });

  it("uploads, binds, serves inline, and clones video attachments end to end", async () => {
    const s = await setup("video-e2e");
    await s.stub.scriptTurns([{ kind: "echoLastUser" }, { kind: "echoLastUser" }]);

    const badUpload = await upload(s, {
      name: "fake.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: WEBM_B64,
    });
    expect(badUpload.status).toBe(400);

    const videoUpload = await upload(s, {
      name: "clip.mp4",
      mimeType: "video/mp4",
      kind: "video",
      data: MP4_B64,
    });
    expect(videoUpload.status).toBe(201);
    const video = videoUpload.body.attachment!;
    expect(video).toMatchObject({
      name: "clip.mp4",
      mimeType: "video/mp4",
      kind: "video",
      size: MP4_BYTES.length,
    });
    expect(video).not.toHaveProperty("data");
    expect(JSON.stringify(video)).not.toContain(MP4_B64);

    const sent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Watch this",
      attachmentIds: [video.id],
      clientId: "vid-msg-1",
    });
    expect(sent.accepted && !sent.queued).toBe(true);
    if (!sent.accepted || sent.queued) return;
    expect(sent.message.attachments).toEqual([video]);

    await waitUntil(async () =>
      (await events(s)).some((event) => event.type === "run.finished" && event.status === "done"),
    );
    const h = await history(s);
    expect(h.messages[0]?.attachments).toEqual([video]);
    expect(JSON.stringify(h)).not.toContain(MP4_B64);
    const reply = h.messages[1]?.text ?? "";
    expect(reply).toContain('VIDEO "clip.mp4"');
    expect(reply).toContain("Video file: its bytes are not included in the prompt.");
    expect(reply).not.toContain("[image ");

    const videoResponse = await api(`/api/bots/${s.botId}/attachments/${video.id}`);
    expect(videoResponse.status).toBe(200);
    expect(videoResponse.headers.get("content-type")).toBe("video/mp4");
    expect(videoResponse.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(videoResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(videoResponse.headers.get("content-security-policy")).toContain("sandbox");
    expect(videoResponse.headers.get("cache-control")).toBe("private, no-store");
    expect(videoResponse.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const responseBytes = new Uint8Array(await videoResponse.arrayBuffer());
    expect(Array.from(responseBytes)).toEqual(Array.from(MP4_BYTES));

    // Reuse preserves video kind and serves the cloned bytes inline too.
    const reused = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "",
      reuseAttachmentMessageId: "vid-msg-1",
      clientId: "vid-msg-2",
    });
    expect(reused.accepted && !reused.queued).toBe(true);
    if (!reused.accepted || reused.queued) return;
    expect(reused.message.attachments?.[0]?.kind).toBe("video");
    const clonedId = reused.message.attachments![0]!.id;
    expect(clonedId).not.toBe(video.id);
    const clonedResponse = await api(`/api/bots/${s.botId}/attachments/${clonedId}`);
    expect(clonedResponse.status).toBe(200);
    expect(clonedResponse.headers.get("content-type")).toBe("video/mp4");
    expect(clonedResponse.headers.get("content-disposition")).toMatch(/^inline;/);
  });
});
