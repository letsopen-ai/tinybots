import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NODE_CAPS_HEADER,
  NODE_CAP_FILE_RELAY,
  parseFrameJson,
  serializeFrame,
  type FileFetchFrame,
  type Frame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import { HUB_INSTANCE_NAME, DEVICE_COOKIE_NAME } from "../src/auth/session";
import { randomBase64Url, sha256Hex, signHmac } from "../src/auth/crypto";
import {
  ensureFileSchema,
  parseSharedFileMetadata,
  readSharedFile,
  saveSharedFile,
} from "../src/bot/stored-files";
import type { Env } from "../src/env";
import {
  FILE_PREVIEW_CSP,
  buildContentDisposition,
  buildRelayUploadUrl,
  ifRangeMatches,
  injectLockdownScript,
  isSafeInlineMime,
  isValidRelayReqId,
  parseRangeHeader,
  sanitizeFileName,
  sanitizeRelayResponseHeaders,
  streamSharedFile,
  streamSharedFilePreview,
} from "../src/file-relay";
import {
  FILE_RELAY_HEADERS,
  formatFileEtag,
  mapFileErrorToResponse,
} from "../src/file-relay-do";
import { isArtifactFramePath, PERMISSIONS_POLICY } from "../src/http/artifact-frame";
import { DEFAULT_HUB_ID } from "../src/hub-do";
import worker from "../src/index";
import { base64UrlEncode } from "../src/machines/crypto";
import { realAccessProof } from "./helpers";

const HOST = "hub.example.test";
const ORIGIN = `https://${HOST}`;
const SIGNING_KEY = "test-session-signing-key";
const workerFetch = (request: Request, targetEnv: Env, ctx: ExecutionContext) =>
  Promise.resolve(
    worker.fetch!(request as Request<unknown, IncomingRequestCfProperties<unknown>>, targetEnv, ctx),
  );

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    HUB: env.HUB,
    BOT: env.BOT,
    FILE_RELAY: env.FILE_RELAY,
    ASSETS: env.ASSETS,
    PUBLIC_HOST: HOST,
    SESSION_SIGNING_KEY: SIGNING_KEY,
    CONNECTOR_MASTER_KEY: "test-connector-master-key",
    BOOTSTRAP_CODE_HASH: "unset",
    ...overrides,
  };
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending);
    },
  };
}

function hubStub() {
  return env.HUB.get(env.HUB.idFromName(HUB_INSTANCE_NAME));
}

function botStub(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

async function activeFileFetchCount(): Promise<number> {
  return runInDurableObject(hubStub(), (instance) => {
    const hub = instance as unknown as { activeFileFetches: Map<string, unknown> };
    return hub.activeFileFetches.size;
  });
}

async function resetHub(): Promise<void> {
  await runInDurableObject(hubStub(), (_instance, state) => {
    const sql = state.storage.sql;
    for (const table of [
      "machine_calls",
      "machines",
      "pairing_codes",
      "tool_sets",
      "bots",
      "devices",
      "device_invites",
    ]) {
      sql.exec(`DELETE FROM ${table}`);
    }
  });
}

async function createAuthedCookie(deviceId = "dev_owner"): Promise<string> {
  const rawToken = randomBase64Url(32);
  const tokenHash = await sha256Hex(rawToken);
  await hubStub().createDevice({ id: deviceId, label: "Browser", tokenHash });
  const sig = await signHmac(SIGNING_KEY, `v1.${rawToken}`);
  return `${DEVICE_COOKIE_NAME}=v1.${rawToken}.${sig}`;
}

async function generateIdentity(): Promise<{ privateKey: CryptoKey; pubkey: string }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  return { privateKey: kp.privateKey, pubkey: base64UrlEncode(rawPub) };
}

async function signChallenge(
  privateKey: CryptoKey,
  nonce: string,
  machineId: string,
  hubId: string,
): Promise<string> {
  const payload = new TextEncoder().encode(`${nonce}${machineId}${hubId}`);
  const sig = new Uint8Array((await crypto.subtle.sign("Ed25519", privateKey, payload)) as ArrayBuffer);
  return base64UrlEncode(sig);
}

interface FakeNode {
  ws: WebSocket;
  machineId: string;
  received: Frame[];
  features: Extract<Frame, { t: "hub_features" }> | null;
  waitForFrame: <T extends Frame["t"]>(
    type: T,
    predicate?: (frame: Extract<Frame, { t: T }>) => boolean,
    timeoutMs?: number,
  ) => Promise<Extract<Frame, { t: T }>>;
  send: (frame: Frame) => void;
  close: () => void;
}

async function pairAndConnectNode(
  testEnv: Env,
  options: { machineId?: string; name?: string; caps?: string[] } = {},
): Promise<FakeNode> {
  const { privateKey, pubkey } = await generateIdentity();
  const codeHash = await sha256Hex(`pair_${Math.random()}`);
  const auth = await realAccessProof(hubStub(), { kind: "pairing-code" }, { host: HOST });
  const codeRes = await hubStub().createPairingCode(
    { codeHash, expiresAt: Date.now() + 60_000 },
    auth,
  );
  if (!codeRes.ok) throw new Error(`pairing code failed: ${codeRes.error}`);
  const paired = await hubStub().pairMachine({
    pairingCodeHash: codeHash,
    name: options.name ?? "studio-mac",
    platform: "macos",
    pubkey,
    now: Date.now(),
  });
  await hubStub().approveMachine(paired.id);
  const machineId = paired.id;

  const headers = new Headers({
    Upgrade: "websocket",
    Host: HOST,
  });
  if (options.caps && options.caps.length > 0) {
    headers.set(NODE_CAPS_HEADER, options.caps.join(","));
  }
  const { ctx } = makeCtx();
  const upgradeRes = await workerFetch(
    new Request(`${ORIGIN}/ws/node`, { headers }),
    testEnv,
    ctx,
  );
  expect(upgradeRes.status).toBe(101);
  const ws = upgradeRes.webSocket!;
  ws.accept();

  const received: Frame[] = [];
  const waiters: Array<{
    type: Frame["t"];
    predicate?: (frame: Frame) => boolean;
    resolve: (frame: Frame) => void;
    reject: (error: Error) => void;
  }> = [];

  ws.addEventListener("close", (event) => {
    while (waiters.length > 0) {
      const w = waiters.shift()!;
      w.reject(new Error(`ws closed (${event.code}: ${event.reason}) while waiting for ${w.type}`));
    }
  });

  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const frame = parseFrameJson(event.data);
    received.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i]!;
      if (w.type === frame.t && (!w.predicate || w.predicate(frame))) {
        waiters.splice(i, 1);
        w.resolve(frame);
      }
    }
  });

  const waitForFrame = <T extends Frame["t"]>(
    type: T,
    predicate?: (frame: Extract<Frame, { t: T }>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Extract<Frame, { t: T }>> => {
    const existing = received.find(
      (f): f is Extract<Frame, { t: T }> =>
        f.t === type && (!predicate || predicate(f as Extract<Frame, { t: T }>)),
    );
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for frame ${type}`));
      }, timeoutMs);
      waiters.push({
        type,
        predicate: predicate as ((frame: Frame) => boolean) | undefined,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame as Extract<Frame, { t: T }>);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  };

  ws.send(
    serializeFrame({
      t: "hello",
      m: machineId,
      hub_id: DEFAULT_HUB_ID,
      platform: "macos",
      node_version: "0.9.0",
    }),
  );
  const challenge = await waitForFrame("challenge");
  const sig = await signChallenge(privateKey, challenge.nonce, machineId, DEFAULT_HUB_ID);
  ws.send(serializeFrame({ t: "auth", sig }));
  const features = await waitForFrame("hub_features");

  return {
    ws,
    machineId,
    received,
    features,
    waitForFrame,
    send: (frame) => ws.send(serializeFrame(frame)),
    close: () => ws.close(1000, "test_done"),
  };
}

async function seedBotAndFile(
  botId: string,
  machineId: string,
  overrides: Partial<{
    fileId: string;
    name: string;
    mime: string;
    size: number;
    mtimeMs: number;
    kind: "audio" | "pdf" | "html" | "image" | "text" | "other";
    durationMs: number;
  }> = {},
) {
  const existing = await hubStub().getBot(botId);
  if (!existing) {
    await hubStub().createBot({
      id: botId,
      name: `Bot ${botId}`,
      themeColor: "mint-deep",
      avatar: "auto",
    });
  }
  const fileId = overrides.fileId ?? `fl_${randomBase64Url(12)}`;
  const metadata = {
    file_id: fileId,
    name: overrides.name ?? "clip.mp3",
    mime: overrides.mime ?? "audio/mpeg",
    size: overrides.size ?? 1024,
    mtime_ms: overrides.mtimeMs ?? 1700000000000,
    kind: overrides.kind ?? ("audio" as const),
    ...(overrides.durationMs !== undefined ? { duration_ms: overrides.durationMs } : {}),
  };
  await runInDurableObject(botStub(botId), (_instance, state) => {
    ensureFileSchema(state.storage.sql);
    saveSharedFile(state.storage.sql, {
      chatId: "chat_1",
      runId: "run_1",
      machineId,
      metadata,
      createdAt: 1700000000000,
    });
  });
  return { fileId, metadata };
}

function makeProducerHeaders(input: {
  token: string;
  status?: 200 | 206;
  contentType?: string;
  contentLength: number;
  fileSize?: number;
  mtimeMs?: number;
  fileName?: string;
  contentRange?: string;
}): Headers {
  const headers = new Headers();
  headers.set("authorization", `Bearer ${input.token}`);
  headers.set("content-type", input.contentType ?? "application/octet-stream");
  headers.set("content-length", String(input.contentLength));
  headers.set(FILE_RELAY_HEADERS.status, String(input.status ?? 200));
  if (input.fileSize !== undefined) {
    headers.set(FILE_RELAY_HEADERS.size, String(input.fileSize));
  }
  if (input.mtimeMs !== undefined) {
    headers.set(FILE_RELAY_HEADERS.mtime, String(input.mtimeMs));
  }
  if (input.fileName !== undefined) {
    headers.set(FILE_RELAY_HEADERS.name, encodeURIComponent(input.fileName));
  }
  if (input.contentRange !== undefined) {
    headers.set(FILE_RELAY_HEADERS.contentRange, input.contentRange);
  }
  return headers;
}

describe("file relay helpers", () => {
  it("parses strict single Range headers and ignores malformed or multi-ranges", () => {
    expect(parseRangeHeader("bytes=0-10")).toEqual({ start: 0, end: 10 });
    expect(parseRangeHeader("bytes=50-")).toEqual({ start: 50 });
    expect(parseRangeHeader("bytes=-128")).toEqual({ suffix: 128 });
    expect(parseRangeHeader("bytes=10-5")).toBeNull();
    expect(parseRangeHeader("bytes=-0")).toBeNull();
    expect(parseRangeHeader("bytes=-")).toBeNull();
    expect(parseRangeHeader("bytes=0-1, 2-3")).toBeNull();
    expect(parseRangeHeader("items=0-5")).toBeNull();
    expect(parseRangeHeader(null)).toBeNull();
  });

  it("evaluates If-Range with exact HTTP-date equality and strong ETag (L5)", () => {
    const mtimeMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const etag = formatFileEtag("fl_abc", mtimeMs, 42);
    expect(etag).toBe(`"fl_abc-${mtimeMs}-42"`);
    expect(ifRangeMatches(null, etag, mtimeMs)).toBe(true);
    expect(ifRangeMatches(etag, etag, mtimeMs)).toBe(true);
    expect(ifRangeMatches(`W/${etag}`, etag, mtimeMs)).toBe(false);
    expect(ifRangeMatches('"other"', etag, mtimeMs)).toBe(false);
    // Exact equality passes.
    expect(ifRangeMatches(new Date(mtimeMs).toUTCString(), etag, mtimeMs)).toBe(true);
    // Older AND newer dates both fail exact equality per RFC 9110 §13.1.5.
    expect(ifRangeMatches(new Date(mtimeMs - 2000).toUTCString(), etag, mtimeMs)).toBe(false);
    expect(ifRangeMatches(new Date(mtimeMs + 2000).toUTCString(), etag, mtimeMs)).toBe(false);
  });

  it("validates public relay reqId strictly as fr_<uuid> (L6)", () => {
    expect(isValidRelayReqId(`fr_${crypto.randomUUID()}`)).toBe(true);
    expect(isValidRelayReqId("fr_not-a-uuid")).toBe(false);
    expect(isValidRelayReqId("req_123")).toBe(false);
    expect(isValidRelayReqId("fr_00000000-0000-0000-0000-000000000000/extra")).toBe(false);
  });

  it("enforces MIME allowlist, preserves/appends charset=utf-8 on text types (L3), and sanitizes filenames", () => {
    expect(isSafeInlineMime("audio/mpeg")).toBe(true);
    expect(isSafeInlineMime("video/mp4")).toBe(true);
    expect(isSafeInlineMime("image/png")).toBe(true);
    expect(isSafeInlineMime("image/webp")).toBe(true);
    expect(isSafeInlineMime("application/pdf")).toBe(true);
    expect(isSafeInlineMime("text/plain; charset=utf-8")).toBe(true);
    expect(isSafeInlineMime("text/markdown")).toBe(true);
    expect(isSafeInlineMime("text/csv")).toBe(true);
    expect(isSafeInlineMime("application/json")).toBe(true);
    expect(isSafeInlineMime("text/html")).toBe(false);
    expect(isSafeInlineMime("image/svg+xml")).toBe(false);
    expect(isSafeInlineMime("application/xhtml+xml")).toBe(false);
    expect(isSafeInlineMime("application/xml")).toBe(false);
    expect(isSafeInlineMime("audio/svg+xml")).toBe(false);

    const file = {
      fileId: "fl_txt",
      chatId: "c1",
      runId: "r1",
      messageId: null,
      machineId: "m1",
      name: "notes.txt",
      mime: "text/plain",
      size: 5,
      mtimeMs: 1000,
      kind: "text" as const,
      durationMs: null,
      createdAt: 1000,
    };
    const { headers } = sanitizeRelayResponseHeaders({
      upstream: new Headers({ "content-type": "text/plain" }),
      file,
      forceDownload: false,
      status: 200,
      contentLength: 5,
      contentRange: null,
    });
    expect(headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const cleaned = sanitizeFileName(encodeURIComponent('a/b\\c\r\n"report café.html"'), "fallback");
    expect(cleaned).toBe("a_b_creport café.html");
    const disp = buildContentDisposition("attachment", cleaned);
    expect(disp).toContain('attachment; filename="a_b_creport caf_.html"; filename*=UTF-8\'\'');
    expect(disp).not.toContain("\r");
    expect(disp).not.toContain("\n");
  });

  it("builds upload URL from trusted Hub origin and ignores X-Forwarded-Host", () => {
    const testEnv = makeEnv();
    const req = new Request(`${ORIGIN}/api/bots/b1/files/f1`, {
      headers: { "x-forwarded-host": "evil.attacker.test" },
    });
    const reqId = `fr_${crypto.randomUUID()}`;
    expect(buildRelayUploadUrl(req, testEnv, reqId)).toBe(
      `https://${HOST}/api/relay/upload/${reqId}`,
    );
  });

  it("maps file_error codes to fixed safe responses without echoing node text", async () => {
    const r404 = mapFileErrorToResponse("not_found");
    expect(r404.status).toBe(404);
    expect(await r404.text()).not.toContain("/Users/");
    expect(mapFileErrorToResponse("forbidden").status).toBe(403);
    expect(mapFileErrorToResponse("revoked").status).toBe(403);
    const r416 = mapFileErrorToResponse("range_not_satisfiable", 4096);
    expect(r416.status).toBe(416);
    expect(r416.headers.get("content-range")).toBe("bytes */4096");
    expect(mapFileErrorToResponse("invalid_url").status).toBe(502);
    expect(mapFileErrorToResponse("io_error").status).toBe(502);
  });

  it("prepends lockdown script ahead of all untrusted HTML including <head> bypasses (R1)", () => {
    const bypasses = [
      "<!doctype html><script>evil</script><head></head>",
      "<!doctype html><!--<head>--><script>evil</script>",
      "<!DOCTYPE HTML><script>evil</script>",
      "<script>evil</script>",
    ];
    for (const input of bypasses) {
      const out = injectLockdownScript(input);
      expect(out.startsWith("<!doctype html><script>")).toBe(true);
      const lockdownIdx = out.indexOf("XSLTProcessor");
      const evilIdx = out.indexOf("<script>evil</script>");
      expect(lockdownIdx).toBeGreaterThan(0);
      expect(evilIdx).toBeGreaterThan(lockdownIdx);
      expect(out.toLowerCase().match(/<!doctype\b/g)?.length).toBe(1);
    }
  });

  it("whitelists file preview route in isArtifactFramePath", () => {
    expect(isArtifactFramePath("/api/bots/b1/files/f1/preview")).toBe(true);
    expect(isArtifactFramePath("/api/bots/b1/files/f1")).toBe(false);
    expect(isArtifactFramePath("/api/bots/b1/files/f1/meta")).toBe(false);
  });

  it("parses and validates SharedFileMetadata without keeping local paths", () => {
    const parsed = parseSharedFileMetadata(
      JSON.stringify({
        file_id: "fl_1",
        name: "song.mp3",
        mime: "audio/mpeg",
        size: 123,
        mtime_ms: 456,
        kind: "audio",
        path: "/secret/local/song.mp3",
      }),
    );
    expect(parsed).toEqual({
      file_id: "fl_1",
      name: "song.mp3",
      mime: "audio/mpeg",
      size: 123,
      mtime_ms: 456,
      kind: "audio",
    });
    expect("path" in parsed!).toBe(false);
    expect(parseSharedFileMetadata('{"file_id":"","name":"x"}')).toBeNull();
    expect(parseSharedFileMetadata("not json")).toBeNull();
  });
});

describe("FileRelayDO", () => {
  it("streams full body with FixedLengthStream, headers, and holds POST open until done", async () => {
    const reqId = `fr_${crypto.randomUUID()}`;
    const token = randomBase64Url(24);
    const payload = new TextEncoder().encode("hello streaming relay world!");
    const stub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));

    await stub.register({
      reqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_1",
      botId: "b1",
      token,
      method: "GET",
      expectedMtimeMs: 1700000000000,
    });

    const consumePromise = stub.fetch(new Request("https://file-relay/consume"));

    // Wrong token guess returns 403 and does NOT burn the valid token.
    const wrongRes = await stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token: "wrong-token-guess",
          contentLength: payload.byteLength,
          fileSize: payload.byteLength,
          mtimeMs: 1700000000000,
        }),
        body: payload,
      }),
    );
    expect(wrongRes.status).toBe(403);

    const uploadPromise = stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token,
          contentType: "text/plain",
          contentLength: payload.byteLength,
          fileSize: payload.byteLength,
          mtimeMs: 1700000000000,
          fileName: "hello.txt",
        }),
        body: payload,
      }),
    );

    const consumerRes = await consumePromise;
    expect(consumerRes.status).toBe(200);
    expect(consumerRes.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(consumerRes.headers.get("accept-ranges")).toBe("bytes");
    expect(consumerRes.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(consumerRes.headers.get("etag")).toBe(`"fl_1-1700000000000-${payload.byteLength}"`);

    const received = new Uint8Array(await consumerRes.arrayBuffer());
    expect(received).toEqual(payload);
    expect((await uploadPromise).status).toBe(200);

    // Replaying the valid single-use token is rejected with 403.
    const replayRes = await stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token,
          contentLength: payload.byteLength,
          fileSize: payload.byteLength,
        }),
        body: payload,
      }),
    );
    expect(replayRes.status).toBe(403);

    // Late file_error after settlement is cleanly ignored.
    expect((await stub.handleFileError({ code: "io_error" })).ignored).toBe(true);
  });

  it("supports Range/206, suffix range, HEAD, and rejects missing expected mtime/size (L2)", async () => {
    const reqId = `fr_${crypto.randomUUID()}`;
    const token = randomBase64Url(24);
    const body = new TextEncoder().encode("0123456789");
    const stub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));

    await stub.register({
      reqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_range",
      botId: "b1",
      token,
      method: "GET",
      expectedRange: { suffix: 4 },
    });

    const consumePromise = stub.fetch(new Request("https://file-relay/consume"));
    const uploadPromise = stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token,
          status: 206,
          contentLength: 4,
          fileSize: body.byteLength,
          contentRange: "bytes 6-9/10",
        }),
        body: body.slice(6),
      }),
    );
    const consumer = await consumePromise;
    expect(consumer.status).toBe(206);
    expect(consumer.headers.get("content-range")).toBe("bytes 6-9/10");
    expect(await consumer.text()).toBe("6789");
    expect((await uploadPromise).status).toBe(200);

    // L2: Missing X-File-Mtime when expectedMtimeMs is set -> 409.
    const l2ReqId = `fr_${crypto.randomUUID()}`;
    const l2Token = randomBase64Url(24);
    const l2Stub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(l2ReqId));
    await l2Stub.register({
      reqId: l2ReqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_l2",
      botId: "b1",
      token: l2Token,
      method: "GET",
      expectedRange: { start: 0, end: 3 },
      expectedMtimeMs: 1000,
    });
    const l2Consume = l2Stub.fetch(new Request("https://file-relay/consume"));
    const l2Upload = await l2Stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token: l2Token,
          status: 206,
          contentLength: 4,
          fileSize: 10,
          contentRange: "bytes 0-3/10",
        }),
        body: body.slice(0, 4),
      }),
    );
    expect(l2Upload.status).toBe(409);
    expect((await l2Consume).status).toBe(409);

    // L2: Missing X-File-Size when expectedSize is set -> 409.
    const sReqId = `fr_${crypto.randomUUID()}`;
    const sToken = randomBase64Url(24);
    const sStub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(sReqId));
    await sStub.register({
      reqId: sReqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_l2s",
      botId: "b1",
      token: sToken,
      method: "GET",
      expectedRange: { start: 0, end: 3 },
      expectedSize: 10,
    });
    const sConsume = sStub.fetch(new Request("https://file-relay/consume"));
    const sUpload = await sStub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token: sToken,
          status: 206,
          contentLength: 4,
          contentRange: "bytes 0-3/10",
        }),
        body: body.slice(0, 4),
      }),
    );
    expect(sUpload.status).toBe(409);
    expect((await sConsume).status).toBe(409);
  });

  it("detects truncated upload via FixedLengthStream and rejects mtime mismatch", async () => {
    const reqId = `fr_${crypto.randomUUID()}`;
    const token = randomBase64Url(24);
    const stub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));
    await stub.register({
      reqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_trunc",
      botId: "b1",
      token,
      method: "GET",
    });

    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("short"));
        controller.close();
      },
    });
    const consumePromise = stub.fetch(new Request("https://file-relay/consume"));
    const uploadPromise = stub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token,
          contentLength: 100,
          fileSize: 100,
        }),
        body: truncatedStream,
      }),
    );
    const consumer = await consumePromise;
    await expect(consumer.arrayBuffer()).rejects.toThrow();
    expect((await uploadPromise).status).toBe(502);
  });

  it("times out with 504 when no POST or file_error arrives", async () => {
    const reqId = `fr_${crypto.randomUUID()}`;
    const token = randomBase64Url(24);
    const stub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));
    await stub.register({
      reqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_timeout",
      botId: "b1",
      token,
      method: "GET",
      timeoutMs: 80,
    });
    const res = await stub.fetch(new Request("https://file-relay/consume"));
    expect(res.status).toBe(504);
  });
});

describe("HubDO control relay + API routes + review fixes", () => {
  beforeEach(async () => {
    await resetHub();
  });

  it("gates hub_features.file_relay on NODE_CAPS and rejects offline/old nodes", async () => {
    const testEnv = makeEnv();
    const oldNode = await pairAndConnectNode(testEnv, { name: "old-mac", caps: [] });
    expect(oldNode.features?.file_relay).toBeUndefined();

    const oldRes = await hubStub().startFileFetch({
      machineId: oldNode.machineId,
      reqId: `fr_${crypto.randomUUID()}`,
      fileId: "fl_1",
      uploadUrl: `${ORIGIN}/api/relay/upload/fr_old`,
      token: "tok_old",
    });
    expect(oldRes).toMatchObject({ ok: false, status: 501, code: "node_upgrade_required" });
    oldNode.close();

    const offlineRes = await hubStub().startFileFetch({
      machineId: oldNode.machineId,
      reqId: `fr_${crypto.randomUUID()}`,
      fileId: "fl_1",
      uploadUrl: `${ORIGIN}/api/relay/upload/fr_off`,
      token: "tok_off",
    });
    expect(offlineRes).toMatchObject({ ok: false, status: 503, code: "machine_offline" });

    const newNode = await pairAndConnectNode(testEnv, {
      name: "new-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    expect(newNode.features?.file_relay).toBe(true);
    newNode.close();
  });

  it("cleans up activeFileFetches after GET, HEAD, and failure without leaking (M1)", async () => {
    const testEnv = makeEnv();
    const cookie = await createAuthedCookie();
    const node = await pairAndConnectNode(testEnv, {
      name: "clean-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    const payload = new TextEncoder().encode("0123456789abcdef");
    const { fileId } = await seedBotAndFile("bot_clean", node.machineId, {
      name: "data.bin",
      mime: "application/octet-stream",
      size: payload.byteLength,
      kind: "other",
    });
    const answered = new Set<string>();
    const serveNext = async (failCode?: "not_found") => {
      const f = (await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id))) as FileFetchFrame;
      answered.add(f.req_id);
      if (failCode) {
        node.send({ t: "file_error", req_id: f.req_id, code: failCode, message: "missing" });
        return;
      }
      const start = f.range?.start ?? 0;
      const end = Math.min(f.range?.end ?? payload.byteLength - 1, payload.byteLength - 1);
      const slice = payload.slice(start, end + 1);
      const { ctx: upCtx } = makeCtx();
      await workerFetch(
        new Request(f.upload_url, {
          method: "POST",
          headers: makeProducerHeaders({
            token: f.token,
            status: 206,
            contentLength: slice.byteLength,
            fileSize: payload.byteLength,
            mtimeMs: 1700000000000,
            fileName: "data.bin",
            contentRange: `bytes ${start}-${end}/${payload.byteLength}`,
          }),
          body: slice,
        }),
        testEnv,
        upCtx,
      );
    };

    const { ctx: c1, flush } = makeCtx();
    // 1. Successful GET
    const getP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_clean/files/${fileId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const up1 = serveNext();
    const getRes = await getP;
    expect(getRes.status).toBe(200);
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(payload);
    await up1;
    await flush();
    await new Promise((r) => setTimeout(r, 30));
    expect(await activeFileFetchCount()).toBe(0);

    // 2. Successful HEAD
    const headP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_clean/files/${fileId}`, {
        method: "HEAD",
        headers: { cookie },
      }),
      testEnv,
      c1,
    );
    const up2 = serveNext();
    const headRes = await headP;
    expect(headRes.status).toBe(200);
    await up2;
    await flush();
    await new Promise((r) => setTimeout(r, 30));
    expect(await activeFileFetchCount()).toBe(0);

    // 3. Failure via file_error
    const failP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_clean/files/${fileId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    await serveNext("not_found");
    expect((await failP).status).toBe(404);
    await new Promise((r) => setTimeout(r, 30));
    expect(await activeFileFetchCount()).toBe(0);

    node.close();
  });

  it("preserves share_file across first reconnect status frame and survives hibernation (R2)", async () => {
    const testEnv = makeEnv();
    const { privateKey, pubkey } = await generateIdentity();
    const codeHash = await sha256Hex(`pair_r2_${Math.random()}`);
    const auth = await realAccessProof(hubStub(), { kind: "pairing-code" }, { host: HOST });
    const codeRes = await hubStub().createPairingCode(
      { codeHash, expiresAt: Date.now() + 60_000 },
      auth,
    );
    if (!codeRes.ok) throw new Error(codeRes.error);
    const paired = await hubStub().pairMachine({
      pairingCodeHash: codeHash,
      name: "reconn-mac",
      platform: "macos",
      pubkey,
      now: Date.now(),
    });
    await hubStub().approveMachine(paired.id);
    const machineId = paired.id;

    const connectSocket = async () => {
      const { ctx } = makeCtx();
      const up = await workerFetch(
        new Request(`${ORIGIN}/ws/node`, {
          headers: {
            Upgrade: "websocket",
            Host: HOST,
            [NODE_CAPS_HEADER]: NODE_CAP_FILE_RELAY,
          },
        }),
        testEnv,
        ctx,
      );
      expect(up.status).toBe(101);
      const ws = up.webSocket!;
      ws.accept();
      const queue: Frame[] = [];
      const waiters: Array<(f: Frame) => void> = [];
      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const frame = parseFrameJson(event.data);
        const w = waiters.shift();
        if (w) w(frame);
        else queue.push(frame);
      });
      const next = () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise<Frame>((resolve) => waiters.push(resolve));
      ws.send(
        serializeFrame({
          t: "hello",
          m: machineId,
          hub_id: DEFAULT_HUB_ID,
          platform: "macos",
          node_version: "0.9.0",
        }),
      );
      const challenge = await next();
      if (challenge.t !== "challenge") throw new Error("expected challenge");
      const sig = await signChallenge(privateKey, challenge.nonce, machineId, DEFAULT_HUB_ID);
      ws.send(serializeFrame({ t: "auth", sig }));
      const features = await next();
      expect(features).toMatchObject({ t: "hub_features", file_relay: true });
      return ws;
    };

    const storedToolNames = async (): Promise<string[]> => {
      const info = (await hubStub().listMachineInfo()).find((m) => m.id === machineId);
      const tools = JSON.parse(info?.toolsJson ?? "[]") as ToolDescriptor[];
      return tools.map((t) => t.def.name);
    };

    const shareFileTool: ToolDescriptor = {
      def: { name: "share_file", inputSchema: { type: "object" } },
      kind: "fs",
      readonly: true,
    };
    const otherTool: ToolDescriptor = {
      def: { name: "fs_list", inputSchema: { type: "object" } },
      kind: "fs",
      readonly: true,
    };

    // Initial connection enables Files (reports share_file).
    const ws1 = await connectSocket();
    ws1.send(
      serializeFrame({
        t: "status",
        m: machineId,
        paused: false,
        tools_hash: "h1",
        tools: [otherTool, shareFileTool],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(await storedToolNames()).toContain("share_file");
    ws1.close(1000, "reconnect");
    await new Promise((r) => setTimeout(r, 30));

    // Reconnect: first status frame omits share_file -> preserved!
    const ws2 = await connectSocket();
    ws2.send(
      serializeFrame({
        t: "status",
        m: machineId,
        paused: false,
        tools_hash: "h2",
        tools: [otherTool],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(await storedToolNames()).toContain("share_file");

    // Evict HubDO (simulate hibernation) before second status frame!
    await evictDurableObject(hubStub() as never);

    // After wake, turning Files off (second status frame without share_file) MUST remove share_file!
    ws2.send(
      serializeFrame({
        t: "status",
        m: machineId,
        paused: false,
        tools_hash: "h3",
        tools: [otherTool],
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(await storedToolNames()).not.toContain("share_file");
    ws2.close(1000, "done");
  });

  it("blocks cross-machine file_error spoofing and fails in-flight transfers on disconnect", async () => {
    const testEnv = makeEnv();
    const nodeA = await pairAndConnectNode(testEnv, {
      name: "mac-a",
      caps: [NODE_CAP_FILE_RELAY],
    });
    const nodeB = await pairAndConnectNode(testEnv, {
      name: "mac-b",
      caps: [NODE_CAP_FILE_RELAY],
    });

    const reqId = `fr_${crypto.randomUUID()}`;
    const token = randomBase64Url(24);
    const relayStub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));
    await relayStub.register({
      reqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: nodeA.machineId,
      fileId: "fl_a",
      botId: "bot_a",
      token,
      method: "GET",
      timeoutMs: 5_000,
    });

    await hubStub().startFileFetch({
      machineId: nodeA.machineId,
      reqId,
      fileId: "fl_a",
      uploadUrl: `${ORIGIN}/api/relay/upload/${reqId}`,
      token,
    });
    await nodeA.waitForFrame("file_fetch", (f) => f.req_id === reqId);

    const consumePromise = relayStub.fetch(new Request("https://file-relay/consume"));

    // Spoofed file_error from node B must be ignored!
    nodeB.send({
      t: "file_error",
      req_id: reqId,
      code: "not_found",
      message: "spoofed secret /etc/passwd",
    });
    await new Promise((r) => setTimeout(r, 40));

    // Real disconnect of node A fails the waiting consumer immediately with 502!
    nodeA.close();
    const consumerRes = await consumePromise;
    expect(consumerRes.status).toBe(502);
    expect(await consumerRes.text()).not.toContain("/etc/passwd");
    nodeB.close();
  });

  it("sends file_cancel on abort before POST, mid-stream, and between chunks (M5)", async () => {
    const testEnv = makeEnv();
    const node = await pairAndConnectNode(testEnv, {
      name: "abort-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });

    // 1. Disconnect before POST arrives.
    const ac1 = new AbortController();
    const { ctx: c1, flush: f1 } = makeCtx();
    const { fileId } = await seedBotAndFile("bot_abort", node.machineId, {
      name: "big.bin",
      mime: "application/octet-stream",
      size: 160 * 1024,
      kind: "other",
    });
    const file = (await botStub("bot_abort").getSharedFile("bot_abort", fileId))!;
    const p1 = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_abort/files/${fileId}`, { signal: ac1.signal }),
      env: testEnv,
      ctx: c1,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_abort",
      file,
      method: "GET",
      chunkBytes: 64 * 1024,
    });
    const fetch1 = await node.waitForFrame("file_fetch");
    ac1.abort();
    expect((await p1).status).toBe(499);
    const cancel1 = await node.waitForFrame("file_cancel", (f) => f.req_id === fetch1.req_id);
    expect(cancel1.req_id).toBe(fetch1.req_id);
    await f1();

    // 2. Disconnect mid-stream on a single transfer.
    const ac2 = new AbortController();
    const { ctx: c2, flush: f2 } = makeCtx();
    const p2 = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_abort/files/${fileId}`, { signal: ac2.signal }),
      env: testEnv,
      ctx: c2,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_abort",
      file,
      method: "GET",
      rawRangeHeader: "bytes=0-1023",
      chunkBytes: 64 * 1024,
    });
    const fetch2 = await node.waitForFrame("file_fetch", (f) => f.req_id !== fetch1.req_id);
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const slowBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
        ctrl.enqueue(new Uint8Array(100));
      },
    });
    const { ctx: upCtx2 } = makeCtx();
    const up2 = workerFetch(
      new Request(fetch2.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: fetch2.token,
          status: 206,
          contentLength: 1024,
          fileSize: 160 * 1024,
          mtimeMs: 1700000000000,
          fileName: "big.bin",
          contentRange: "bytes 0-1023/163840",
        }),
        body: slowBody,
      }),
      testEnv,
      upCtx2,
    );
    const res2 = await p2;
    expect(res2.status).toBe(206);
    const reader2 = res2.body!.getReader();
    await reader2.read();
    ac2.abort();
    await reader2.cancel().catch(() => undefined);
    const cancel2 = await node.waitForFrame("file_cancel", (f) => f.req_id === fetch2.req_id);
    expect(cancel2.req_id).toBe(fetch2.req_id);
    try {
      streamController.close();
    } catch {
      // Already cancelled.
    }
    await up2.catch(() => undefined);
    await f2();

    // 3. Disconnect between chunk 1 and chunk 2 on a multi-chunk transfer.
    const ac3 = new AbortController();
    const { ctx: c3, flush: f3 } = makeCtx();
    const seen3 = new Set([fetch1.req_id, fetch2.req_id]);
    const p3 = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_abort/files/${fileId}`, { signal: ac3.signal }),
      env: testEnv,
      ctx: c3,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_abort",
      file,
      method: "GET",
      chunkBytes: 64 * 1024,
    });
    const fetch3a = await node.waitForFrame("file_fetch", (f) => !seen3.has(f.req_id));
    seen3.add(fetch3a.req_id);
    const { ctx: upCtx3a } = makeCtx();
    const up3a = workerFetch(
      new Request(fetch3a.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: fetch3a.token,
          status: 206,
          contentLength: 65536,
          fileSize: 163840,
          mtimeMs: 1700000000000,
          fileName: "big.bin",
          contentRange: "bytes 0-65535/163840",
        }),
        body: new Uint8Array(65536),
      }),
      testEnv,
      upCtx3a,
    );
    const res3 = await p3;
    expect(res3.status).toBe(200);
    // Drain chunk 1 bytes from res3.body so backpressure releases and chunk 2 is requested.
    const reader3 = res3.body!.getReader();
    let drained3 = 0;
    while (drained3 < 65536) {
      const { done, value } = await reader3.read();
      if (done) break;
      drained3 += value?.byteLength ?? 0;
    }
    await up3a;
    // Trigger abort after chunk 1 completes while chunk 2 is requested (no POST yet).
    const fetch3b = await node.waitForFrame("file_fetch", (f) => !seen3.has(f.req_id));
    ac3.abort();
    await reader3.cancel().catch(() => undefined);
    const cancel3 = await node.waitForFrame("file_cancel", (f) => f.req_id === fetch3b.req_id);
    expect(cancel3.req_id).toBe(fetch3b.req_id);
    await f3();
    node.close();
  });

  it("handles HEAD on 5 GB file, grown-file chunking (M3), stale-mtime Range (M4), 0-byte suffix (L1), and L8 telemetry", async () => {
    const testEnv = makeEnv();
    const node = await pairAndConnectNode(testEnv, {
      name: "edge-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    const answered = new Set<string>();
    const { ctx, flush } = makeCtx();

    // L1: 0-byte stored file with suffix range (>64 MiB and small) returns 416 directly.
    const { fileId: emptyId } = await seedBotAndFile("bot_edge", node.machineId, {
      name: "empty.bin",
      mime: "application/octet-stream",
      size: 0,
      kind: "other",
    });
    const emptyFile = (await botStub("bot_edge").getSharedFile("bot_edge", emptyId))!;
    const emptyRes = await streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${emptyId}`),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: emptyFile,
      method: "GET",
      rawRangeHeader: "bytes=-100000000",
    });
    expect(emptyRes.status).toBe(416);
    expect(emptyRes.headers.get("content-range")).toBe("bytes */0");
    expect(node.received.filter((f) => f.t === "file_fetch").length).toBe(0);

    // HEAD on a file shared at 0 bytes MUST still probe { start: 0, end: 0 }!
    const zeroHeadP = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${emptyId}`, { method: "HEAD" }),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: emptyFile,
      method: "HEAD",
    });
    const zeroHeadFetch = await node.waitForFrame("file_fetch", (f) => !answered.has(f.req_id));
    answered.add(zeroHeadFetch.req_id);
    expect(zeroHeadFetch.range).toEqual({ start: 0, end: 0 });
    node.send({
      t: "file_error",
      req_id: zeroHeadFetch.req_id,
      code: "range_not_satisfiable",
      message: "empty",
      size: 0,
    });
    const zeroHeadRes = await zeroHeadP;
    expect(zeroHeadRes.status).toBe(200);
    expect(zeroHeadRes.headers.get("content-length")).toBe("0");

    // M3: HEAD on a 5 GB file asks for a bounded range { start: 0, end: 0 }.
    const fiveGb = 5 * 1024 * 1024 * 1024;
    const { fileId: hugeId } = await seedBotAndFile("bot_edge", node.machineId, {
      name: "huge.iso",
      mime: "application/octet-stream",
      size: fiveGb,
      kind: "other",
    });
    const hugeFile = (await botStub("bot_edge").getSharedFile("bot_edge", hugeId))!;
    const headP = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${hugeId}`, { method: "HEAD" }),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: hugeFile,
      method: "HEAD",
    });
    const headFetch = await node.waitForFrame("file_fetch", (f) => !answered.has(f.req_id));
    answered.add(headFetch.req_id);
    expect(headFetch.range).toEqual({ start: 0, end: 0 });
    const { ctx: hUpCtx } = makeCtx();
    await workerFetch(
      new Request(headFetch.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: headFetch.token,
          status: 206,
          contentLength: 1,
          fileSize: fiveGb,
          mtimeMs: 1700000000000,
          fileName: "huge.iso",
          contentRange: `bytes 0-0/${fiveGb}`,
        }),
        body: new Uint8Array([42]),
      }),
      testEnv,
      hUpCtx,
    );
    const headRes = await headP;
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(fiveGb));
    expect(headRes.body).toBeNull();

    // M3: File shared at 1 KB that grew to 200 KB is fetched strictly in bounded 64 KB chunks!
    const liveTotal = 200 * 1024;
    const chunkBytes = 64 * 1024;
    const grownData = new Uint8Array(liveTotal);
    for (let i = 0; i < liveTotal; i += 1) grownData[i] = i % 199;
    const { fileId: grownId } = await seedBotAndFile("bot_edge", node.machineId, {
      name: "grown.log",
      mime: "text/plain",
      size: 1024, // stale small share-time size!
      mtimeMs: 1000,
      kind: "text",
    });
    const grownFile = (await botStub("bot_edge").getSharedFile("bot_edge", grownId))!;
    const grownRanges: Array<{ start?: number; end?: number }> = [];
    const grownResponder = (async () => {
      for (let i = 0; i < 4; i += 1) {
        const f = await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id));
        answered.add(f.req_id);
        const start = f.range!.start!;
        const end = Math.min(f.range!.end!, liveTotal - 1);
        grownRanges.push({ start: f.range!.start, end: f.range!.end });
        const slice = grownData.slice(start, end + 1);
        const { ctx: upCtx } = makeCtx();
        void workerFetch(
          new Request(f.upload_url, {
            method: "POST",
            headers: makeProducerHeaders({
              token: f.token,
              status: 206,
              contentType: "text/plain",
              contentLength: slice.byteLength,
              fileSize: liveTotal,
              mtimeMs: 2000, // changed since share_file!
              fileName: "grown.log",
              contentRange: `bytes ${start}-${end}/${liveTotal}`,
            }),
            body: slice,
          }),
          testEnv,
          upCtx,
        );
      }
    })();
    const grownRes = await streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${grownId}`),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: grownFile,
      method: "GET",
      chunkBytes,
    });
    expect(grownRes.status).toBe(200);
    expect(grownRes.headers.get("content-length")).toBe(String(liveTotal));
    expect(grownRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(new Uint8Array(await grownRes.arrayBuffer())).toEqual(grownData);
    await grownResponder;
    expect(grownRanges).toEqual([
      { start: 0, end: 65535 },
      { start: 65536, end: 131071 },
      { start: 131072, end: 196607 },
      { start: 196608, end: 204799 },
    ]);

    // M4: Range: bytes=0- after file mtime changed returns 206 with the LIVE ETag (not 409).
    const mtimeResP = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${grownId}`),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: grownFile,
      method: "GET",
      rawRangeHeader: "bytes=0-1023",
      chunkBytes,
    });
    const mFetch = await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id));
    answered.add(mFetch.req_id);
    const { ctx: mUpCtx } = makeCtx();
    await workerFetch(
      new Request(mFetch.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: mFetch.token,
          status: 206,
          contentLength: 1024,
          fileSize: liveTotal,
          mtimeMs: 9999, // newer than share-time mtime 1000!
          fileName: "grown.log",
          contentRange: `bytes 0-1023/${liveTotal}`,
        }),
        body: grownData.slice(0, 1024),
      }),
      testEnv,
      mUpCtx,
    );
    const mtimeRes = await mtimeResP;
    expect(mtimeRes.status).toBe(206);
    expect(mtimeRes.headers.get("etag")).toBe(`"${grownId}-9999-${liveTotal}"`);
    await mtimeRes.arrayBuffer();

    // L8: Mid-download mtime change on chunk 2 emits error telemetry with reason.
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const driftP = streamSharedFile({
      request: new Request(`${ORIGIN}/api/bots/bot_edge/files/${grownId}`),
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_edge",
      file: grownFile,
      method: "GET",
      chunkBytes,
    });
    const d1 = await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id));
    answered.add(d1.req_id);
    const { ctx: d1Ctx } = makeCtx();
    void workerFetch(
      new Request(d1.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: d1.token,
          status: 206,
          contentLength: 65536,
          fileSize: liveTotal,
          mtimeMs: 5000,
          fileName: "grown.log",
          contentRange: `bytes 0-65535/${liveTotal}`,
        }),
        body: grownData.slice(0, 65536),
      }),
      testEnv,
      d1Ctx,
    );
    const driftRes = await driftP;
    const driftBodyP = driftRes.arrayBuffer();
    const d2 = await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id));
    answered.add(d2.req_id);
    const { ctx: d2Ctx } = makeCtx();
    void workerFetch(
      new Request(d2.upload_url, {
        method: "POST",
        headers: makeProducerHeaders({
          token: d2.token,
          status: 206,
          contentLength: 65536,
          fileSize: liveTotal,
          mtimeMs: 6000, // changed mid-stream!
          fileName: "grown.log",
          contentRange: `bytes 65536-131071/${liveTotal}`,
        }),
        body: grownData.slice(65536, 131072),
      }),
      testEnv,
      d2Ctx,
    );
    await expect(driftBodyP).rejects.toThrow();
    await flush();
    const logged = logSpy.mock.calls.map((args) => String(args[0]));
    logSpy.mockRestore();
    expect(
      logged.some((line) => line.includes('"status":"error"') && line.includes('"reason":"chunk_failed_409"')),
    ).toBe(true);

    node.close();
  });

  it("enforces public upload UUID validation, XSS attachment, hardened HTML /preview (M2), inline PDF CSP, and /meta fileRelay", async () => {
    const testEnv = makeEnv();
    const cookie = await createAuthedCookie();
    const node = await pairAndConnectNode(testEnv, {
      name: "studio-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    const { ctx: c1, flush } = makeCtx();

    // L6: non-UUID reqId rejected before DO.
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/relay/upload/req_1`, {
            method: "POST",
            headers: { authorization: "Bearer tok" },
          }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/relay/upload/fr_${crypto.randomUUID()}`, { method: "GET" }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/relay/upload/fr_${crypto.randomUUID()}`, { method: "POST" }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(401);

    const htmlBytes = new TextEncoder().encode(
      '<!doctype html><html><head><link rel="preconnect" href="https://evil.test"></head><body><h1>hi</h1><iframe src="https://evil.test"></iframe></body></html>',
    );
    const { fileId: htmlId } = await seedBotAndFile("bot_1", node.machineId, {
      name: 'report"bad.html',
      mime: "text/html",
      size: htmlBytes.byteLength,
      kind: "html",
    });
    const pdfBytes = new TextEncoder().encode("%PDF-1.4 fake pdf bytes");
    const { fileId: pdfId } = await seedBotAndFile("bot_1", node.machineId, {
      name: "doc.pdf",
      mime: "application/pdf",
      size: pdfBytes.byteLength,
      kind: "pdf",
    });
    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
    );
    const { fileId: svgId } = await seedBotAndFile("bot_1", node.machineId, {
      name: "icon.svg",
      mime: "image/svg+xml",
      size: svgBytes.byteLength,
      kind: "image",
    });
    await hubStub().createBot({
      id: "bot_2",
      name: "Bot 2",
      themeColor: "apricot",
      avatar: "auto",
    });

    expect(
      (await workerFetch(new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}`), testEnv, c1))
        .status,
    ).toBe(401);
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/bots/bot_2/files/${htmlId}`, { headers: { cookie } }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(404);

    // PR 3 prep: /meta includes fileRelay capability flag.
    const metaRes = await workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}/meta`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    expect(metaRes.status).toBe(200);
    expect(await metaRes.json()).toMatchObject({
      fileId: htmlId,
      name: 'report"bad.html',
      mime: "text/html",
      size: htmlBytes.byteLength,
      kind: "html",
      online: true,
      fileRelay: true,
    });

    // /preview rejects top-level document nav and non-HTML files.
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}/preview`, {
            headers: { cookie, "sec-fetch-dest": "document" },
          }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}/preview`, {
            headers: { cookie, "sec-fetch-dest": "iframe" },
          }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(415);

    // M2: Oversized HTML preview rejected with 413.
    const { fileId: bigHtmlId } = await seedBotAndFile("bot_1", node.machineId, {
      name: "huge.html",
      mime: "text/html",
      size: 5 * 1024 * 1024,
      kind: "html",
    });
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/bots/bot_1/files/${bigHtmlId}/preview`, {
            headers: { cookie, "sec-fetch-dest": "iframe" },
          }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(413);

    const answered = new Set<string>();
    const serveNextFetch = async (bytes: Uint8Array, mime: string, name: string) => {
      const f = (await node.waitForFrame("file_fetch", (x) => !answered.has(x.req_id))) as FileFetchFrame;
      answered.add(f.req_id);
      const start = f.range?.start ?? 0;
      const end = Math.min(f.range?.end ?? bytes.byteLength - 1, bytes.byteLength - 1);
      const slice = bytes.slice(start, end + 1);
      const { ctx: upCtx } = makeCtx();
      return workerFetch(
        new Request(f.upload_url, {
          method: "POST",
          headers: makeProducerHeaders({
            token: f.token,
            status: 206,
            contentType: mime,
            contentLength: slice.byteLength,
            fileSize: bytes.byteLength,
            mtimeMs: 1700000000000,
            fileName: name,
            contentRange: `bytes ${start}-${end}/${bytes.byteLength}`,
          }),
          body: slice,
        }),
        testEnv,
        upCtx,
      );
    };

    // HTML on /files/:fileId forced attachment + DENY + nosniff.
    const htmlP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const htmlUp = serveNextFetch(htmlBytes, "text/html", 'report"bad.html');
    const htmlRes = await htmlP;
    expect(htmlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(new Uint8Array(await htmlRes.arrayBuffer())).toEqual(htmlBytes);
    expect((await htmlUp).status).toBe(200);

    // SVG on /files/:fileId forced attachment + DENY + nosniff.
    const svgP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${svgId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const svgUp = serveNextFetch(svgBytes, "image/svg+xml", "icon.svg");
    const svgRes = await svgP;
    expect(svgRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(svgRes.headers.get("x-frame-options")).toBe("DENY");
    expect(new Uint8Array(await svgRes.arrayBuffer())).toEqual(svgBytes);
    expect((await svgUp).status).toBe(200);

    // M2: HTML on /preview includes LOCKDOWN_CSP, webrtc 'block', Permissions-Policy, and strips blocked tags.
    const prevP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}/preview`, {
        headers: { cookie, "sec-fetch-dest": "iframe" },
      }),
      testEnv,
      c1,
    );
    const prevUp = serveNextFetch(htmlBytes, "text/html", "report.html");
    const prevRes = await prevP;
    expect(prevRes.status).toBe(200);
    expect(prevRes.headers.get("content-security-policy")).toBe(FILE_PREVIEW_CSP);
    expect(prevRes.headers.get("content-security-policy")).toContain("webrtc 'block'");
    expect(prevRes.headers.get("content-security-policy")).toContain("require-trusted-types-for 'script'");
    expect(prevRes.headers.get("permissions-policy")).toBe(PERMISSIONS_POLICY);
    expect(prevRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    const previewHtml = await prevRes.text();
    expect(previewHtml).toContain("<blocked-link");
    expect(previewHtml).toContain("<blocked-iframe");
    expect(previewHtml).not.toContain("<link ");
    expect(previewHtml).not.toContain("<iframe ");
    expect(previewHtml).toContain("XSLTProcessor"); // lockdown script injected
    expect((await prevUp).status).toBe(200);

    // PR 3 prep: inline PDF allows SAMEORIGIN and explicitly sets `object-src 'self'`.
    const pdfP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const pdfUp = serveNextFetch(pdfBytes, "application/pdf", "doc.pdf");
    const pdfRes = await pdfP;
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(pdfRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(pdfRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(pdfRes.headers.get("content-security-policy")).toContain("object-src 'self'");
    expect(pdfRes.headers.get("content-security-policy")).not.toContain("object-src 'none'");
    expect(new Uint8Array(await pdfRes.arrayBuffer())).toEqual(pdfBytes);
    expect((await pdfUp).status).toBe(200);

    // ?download=1 forces attachment + DENY on PDF.
    const pdfDlP = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}?download=1`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const pdfDlUp = serveNextFetch(pdfBytes, "application/pdf", "doc.pdf");
    const pdfDlRes = await pdfDlP;
    expect(pdfDlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(pdfDlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(new Uint8Array(await pdfDlRes.arrayBuffer())).toEqual(pdfBytes);
    expect((await pdfDlUp).status).toBe(200);

    // Cross-machine overwrite refused in BotDO storage.
    const rejected = await runInDurableObject(botStub("bot_1"), (_inst, state) =>
      saveSharedFile(state.storage.sql, {
        chatId: "chat_1",
        runId: "run_2",
        machineId: "other_machine",
        metadata: {
          file_id: pdfId,
          name: "spoof.pdf",
          mime: "application/pdf",
          size: 1,
          mtime_ms: 1,
          kind: "pdf",
        },
      }),
    );
    expect(rejected).toBeNull();
    const stillReal = await runInDurableObject(botStub("bot_1"), (_inst, state) =>
      readSharedFile(state.storage.sql, pdfId),
    );
    expect(stillReal?.machineId).toBe(node.machineId);

    // Also test streamSharedFilePreview returns 413 for files > maxPreviewBytes.
    const bigHtmlFile = (await botStub("bot_1").getSharedFile("bot_1", bigHtmlId))!;
    expect(
      (
        await streamSharedFilePreview({
          request: new Request(`${ORIGIN}/api/bots/bot_1/files/${bigHtmlId}/preview`),
          env: testEnv,
          ctx: c1,
          hub: hubStub(),
          hubId: HUB_INSTANCE_NAME,
          botId: "bot_1",
          file: bigHtmlFile,
        })
      ).status,
    ).toBe(413);

    await flush();
    node.close();
  });
});
