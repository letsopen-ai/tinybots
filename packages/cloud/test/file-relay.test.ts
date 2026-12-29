import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  NODE_CAPS_HEADER,
  NODE_CAP_FILE_RELAY,
  parseFrameJson,
  serializeFrame,
  type FileFetchFrame,
  type Frame,
} from "@tinybots/protocol";
import {
  HUB_INSTANCE_NAME,
  DEVICE_COOKIE_NAME,
} from "../src/auth/session";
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
  isSafeInlineMime,
  parseRangeHeader,
  sanitizeFileName,
  streamSharedFile,
} from "../src/file-relay";
import {
  FILE_RELAY_HEADERS,
  formatFileEtag,
  mapFileErrorToResponse,
} from "../src/file-relay-do";
import { isArtifactFramePath } from "../src/http/artifact-frame";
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
  fileSize: number;
  mtimeMs?: number;
  fileName?: string;
  contentRange?: string;
}): Headers {
  const headers = new Headers();
  headers.set("authorization", `Bearer ${input.token}`);
  headers.set("content-type", input.contentType ?? "application/octet-stream");
  headers.set("content-length", String(input.contentLength));
  headers.set(FILE_RELAY_HEADERS.status, String(input.status ?? 200));
  headers.set(FILE_RELAY_HEADERS.size, String(input.fileSize));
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

  it("evaluates If-Range strictly against strong ETag and HTTP-date", () => {
    const mtimeMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const etag = formatFileEtag("fl_abc", mtimeMs, 42);
    expect(etag).toBe(`"fl_abc-${mtimeMs}-42"`);
    expect(ifRangeMatches(null, etag, mtimeMs)).toBe(true);
    expect(ifRangeMatches(etag, etag, mtimeMs)).toBe(true);
    expect(ifRangeMatches(`W/${etag}`, etag, mtimeMs)).toBe(false);
    expect(ifRangeMatches('"other"', etag, mtimeMs)).toBe(false);
    expect(ifRangeMatches(new Date(mtimeMs).toUTCString(), etag, mtimeMs)).toBe(true);
    expect(ifRangeMatches(new Date(mtimeMs - 2000).toUTCString(), etag, mtimeMs)).toBe(false);
  });

  it("enforces MIME allowlist and sanitizes filenames with RFC 5987 encoding", () => {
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
    expect(buildRelayUploadUrl(req, testEnv, "req_123")).toBe(
      `https://${HOST}/api/relay/upload/req_123`,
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
    const reqId = `fr_${randomBase64Url(10)}`;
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
    const uploadRes = await uploadPromise;
    expect(uploadRes.status).toBe(200);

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
    const lateErr = await stub.handleFileError({ code: "io_error" });
    expect(lateErr.ignored).toBe(true);
  });

  it("supports Range/206, suffix range, and HEAD requests", async () => {
    const reqId = `fr_${randomBase64Url(10)}`;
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

    // HEAD request resolves headers with null body.
    const headReqId = `fr_${randomBase64Url(10)}`;
    const headToken = randomBase64Url(24);
    const headStub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(headReqId));
    await headStub.register({
      reqId: headReqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_head",
      botId: "b1",
      token: headToken,
      method: "HEAD",
    });
    const headConsume = headStub.fetch(new Request("https://file-relay/consume", { method: "HEAD" }));
    const headUpload = headStub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token: headToken,
          contentLength: 1024,
          fileSize: 1024,
          mtimeMs: 1700000000000,
          contentType: "audio/mpeg",
        }),
      }),
    );
    const headRes = await headConsume;
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe("1024");
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.body).toBeNull();
    expect((await headUpload).status).toBe(200);
  });

  it("detects truncated upload via FixedLengthStream and rejects mtime mismatch", async () => {
    const reqId = `fr_${randomBase64Url(10)}`;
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

    // Mtime mismatch rejects with 409 so versions are never spliced.
    const mReqId = `fr_${randomBase64Url(10)}`;
    const mToken = randomBase64Url(24);
    const mStub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(mReqId));
    await mStub.register({
      reqId: mReqId,
      hubId: HUB_INSTANCE_NAME,
      machineId: "m1",
      fileId: "fl_mtime",
      botId: "b1",
      token: mToken,
      method: "GET",
      expectedRange: { start: 0, end: 9 },
      expectedMtimeMs: 1000,
    });
    const mConsume = mStub.fetch(new Request("https://file-relay/consume"));
    const mUpload = await mStub.fetch(
      new Request("https://file-relay/upload", {
        method: "POST",
        headers: makeProducerHeaders({
          token: mToken,
          status: 206,
          contentLength: 10,
          fileSize: 100,
          mtimeMs: 2000,
          contentRange: "bytes 0-9/100",
        }),
        body: new Uint8Array(10),
      }),
    );
    expect(mUpload.status).toBe(409);
    expect((await mConsume).status).toBe(409);
  });

  it("times out with 504 when no POST or file_error arrives", async () => {
    const reqId = `fr_${randomBase64Url(10)}`;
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

describe("HubDO control relay + API routes + multi-chunk streaming", () => {
  beforeEach(async () => {
    await resetHub();
  });

  it("gates hub_features.file_relay on NODE_CAPS and rejects offline/old nodes", async () => {
    const testEnv = makeEnv();
    const oldNode = await pairAndConnectNode(testEnv, { name: "old-mac", caps: [] });
    expect(oldNode.features?.file_relay).toBeUndefined();

    const oldRes = await hubStub().startFileFetch({
      machineId: oldNode.machineId,
      reqId: "fr_old",
      fileId: "fl_1",
      uploadUrl: `${ORIGIN}/api/relay/upload/fr_old`,
      token: "tok_old",
    });
    expect(oldRes).toMatchObject({ ok: false, status: 501, code: "node_upgrade_required" });

    const offlineRes = await hubStub().startFileFetch({
      machineId: oldNode.machineId,
      reqId: "fr_off",
      fileId: "fl_1",
      uploadUrl: `${ORIGIN}/api/relay/upload/fr_off`,
      token: "tok_off",
    });
    expect(offlineRes.ok).toBe(false);
    oldNode.close();

    const disconnectedRes = await hubStub().startFileFetch({
      machineId: oldNode.machineId,
      reqId: "fr_off2",
      fileId: "fl_1",
      uploadUrl: `${ORIGIN}/api/relay/upload/fr_off2`,
      token: "tok_off2",
    });
    expect(disconnectedRes).toMatchObject({ ok: false, status: 503, code: "machine_offline" });

    const newNode = await pairAndConnectNode(testEnv, {
      name: "new-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    expect(newNode.features?.file_relay).toBe(true);
    newNode.close();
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

    const reqId = `fr_${randomBase64Url(10)}`;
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

    const started = await hubStub().startFileFetch({
      machineId: nodeA.machineId,
      reqId,
      fileId: "fl_a",
      uploadUrl: `${ORIGIN}/api/relay/upload/${reqId}`,
      token,
    });
    expect(started.ok).toBe(true);
    await nodeA.waitForFrame("file_fetch", (f) => f.req_id === reqId);

    const consumePromise = relayStub.fetch(new Request("https://file-relay/consume"));

    // Spoofed file_error from node B must be ignored!
    nodeB.send({
      t: "file_error",
      req_id: reqId,
      code: "not_found",
      message: "spoofed secret /etc/passwd",
    });

    // Give Hub a tick to process spoofed message.
    await new Promise((r) => setTimeout(r, 40));

    // Real disconnect of node A fails the waiting consumer immediately with 502!
    nodeA.close();
    const consumerRes = await consumePromise;
    expect(consumerRes.status).toBe(502);
    const text = await consumerRes.text();
    expect(text).not.toContain("/etc/passwd");
    nodeB.close();
  });

  it("serves public upload validation, cookie auth, bot ownership, XSS attachment, HTML preview, and PDF inline", async () => {
    const testEnv = makeEnv();
    const cookie = await createAuthedCookie();
    const node = await pairAndConnectNode(testEnv, {
      name: "studio-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });

    // Public upload route rejects missing bearer, bad method, bad reqId before DO.
    const { ctx: c1 } = makeCtx();
    expect(
      (await workerFetch(new Request(`${ORIGIN}/api/relay/upload/req_1`, { method: "GET" }), testEnv, c1))
        .status,
    ).toBe(405);
    expect(
      (await workerFetch(new Request(`${ORIGIN}/api/relay/upload/req_1`, { method: "POST" }), testEnv, c1))
        .status,
    ).toBe(401);
    expect(
      (
        await workerFetch(
          new Request(`${ORIGIN}/api/relay/upload/bad..id`, {
            method: "POST",
            headers: { authorization: "Bearer tok" },
          }),
          testEnv,
          c1,
        )
      ).status,
    ).toBe(400);

    // Seed HTML, SVG, PDF files under bot_1 (and bot_2 for ownership check).
    const htmlBytes = new TextEncoder().encode("<!doctype html><h1>hi</h1><script>1</script>");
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
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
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

    // No cookie -> 401.
    const unauth = await workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}`),
      testEnv,
      c1,
    );
    expect(unauth.status).toBe(401);

    // Wrong bot -> 404.
    const wrongBot = await workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_2/files/${htmlId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    expect(wrongBot.status).toBe(404);

    // /meta endpoint.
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
    });

    // /preview rejects top-level document navigation.
    const docPreview = await workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}/preview`, {
        headers: { cookie, "sec-fetch-dest": "document" },
      }),
      testEnv,
      c1,
    );
    expect(docPreview.status).toBe(403);

    // /preview rejects non-HTML file with 415.
    const pdfPreview = await workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}/preview`, {
        headers: { cookie, "sec-fetch-dest": "iframe" },
      }),
      testEnv,
      c1,
    );
    expect(pdfPreview.status).toBe(415);

    // Helper to answer next file_fetch on fake node via the real public upload route.
    const serveNextFetch = async (bytes: Uint8Array, mime: string, name: string) => {
      const fetchFrame = (await node.waitForFrame("file_fetch", (f) => !answered.has(f.req_id))) as FileFetchFrame;
      answered.add(fetchFrame.req_id);
      const { ctx: upCtx } = makeCtx();
      const upRes = await workerFetch(
        new Request(fetchFrame.upload_url, {
          method: "POST",
          headers: makeProducerHeaders({
            token: fetchFrame.token,
            contentType: mime,
            contentLength: bytes.byteLength,
            fileSize: bytes.byteLength,
            mtimeMs: 1700000000000,
            fileName: name,
          }),
          body: bytes,
        }),
        testEnv,
        upCtx,
      );
      return upRes;
    };
    const answered = new Set<string>();

    // HTML on /files/:fileId MUST be forced attachment with X-Frame-Options: DENY + nosniff.
    const htmlGetPromise = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const htmlUpPromise = serveNextFetch(htmlBytes, "text/html", 'report"bad.html');
    const htmlRes = await htmlGetPromise;
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(htmlRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(new Uint8Array(await htmlRes.arrayBuffer())).toEqual(htmlBytes);
    expect((await htmlUpPromise).status).toBe(200);

    // SVG on /files/:fileId MUST also be forced attachment with X-Frame-Options: DENY + nosniff.
    const svgGetPromise = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${svgId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const svgUpPromise = serveNextFetch(svgBytes, "image/svg+xml", "icon.svg");
    const svgRes = await svgGetPromise;
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("x-frame-options")).toBe("DENY");
    expect(new Uint8Array(await svgRes.arrayBuffer())).toEqual(svgBytes);
    expect((await svgUpPromise).status).toBe(200);

    // HTML on /preview MUST serve opaque-origin sandbox CSP + X-Frame-Options: SAMEORIGIN.
    const previewPromise = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${htmlId}/preview`, {
        headers: { cookie, "sec-fetch-dest": "iframe" },
      }),
      testEnv,
      c1,
    );
    const previewUpPromise = serveNextFetch(htmlBytes, "text/html", "report.html");
    const previewRes = await previewPromise;
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-security-policy")).toBe(FILE_PREVIEW_CSP);
    expect(previewRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await previewRes.arrayBuffer())).toEqual(htmlBytes);
    expect((await previewUpPromise).status).toBe(200);

    // PDF inline MUST allow SAMEORIGIN framing; ?download=1 forces attachment + DENY.
    const pdfPromise = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const pdfUpPromise = serveNextFetch(pdfBytes, "application/pdf", "doc.pdf");
    const pdfRes = await pdfPromise;
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(pdfRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(pdfRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(new Uint8Array(await pdfRes.arrayBuffer())).toEqual(pdfBytes);
    expect((await pdfUpPromise).status).toBe(200);

    const pdfDlPromise = workerFetch(
      new Request(`${ORIGIN}/api/bots/bot_1/files/${pdfId}?download=1`, { headers: { cookie } }),
      testEnv,
      c1,
    );
    const pdfDlUpPromise = serveNextFetch(pdfBytes, "application/pdf", "doc.pdf");
    const pdfDlRes = await pdfDlPromise;
    expect(pdfDlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(pdfDlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(new Uint8Array(await pdfDlRes.arrayBuffer())).toEqual(pdfBytes);
    expect((await pdfDlUpPromise).status).toBe(200);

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

    node.close();
  });

  it("stitches large files across multiple bounded chunks seamlessly", async () => {
    const testEnv = makeEnv();
    const node = await pairAndConnectNode(testEnv, {
      name: "big-file-mac",
      caps: [NODE_CAP_FILE_RELAY],
    });
    const totalSize = 160 * 1024; // 160 KiB
    const chunkBytes = 64 * 1024; // 64 KiB -> 3 chunks (64k, 64k, 32k)
    const fullData = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i += 1) {
      fullData[i] = i % 251;
    }

    const { fileId } = await seedBotAndFile("bot_chunk", node.machineId, {
      name: "big.bin",
      mime: "application/octet-stream",
      size: totalSize,
      mtimeMs: 1700000000000,
      kind: "other",
    });
    const file = (await botStub("bot_chunk").getSharedFile("bot_chunk", fileId))!;
    const { ctx, flush } = makeCtx();
    const req = new Request(`${ORIGIN}/api/bots/bot_chunk/files/${fileId}`);

    const seenRanges: Array<{ start?: number; end?: number }> = [];
    const responder = (async () => {
      const answered = new Set<string>();
      for (let idx = 0; idx < 3; idx += 1) {
        const frame = await node.waitForFrame("file_fetch", (f) => !answered.has(f.req_id));
        answered.add(frame.req_id);
        const start = frame.range!.start!;
        const end = frame.range!.end!;
        seenRanges.push({ start, end });
        const slice = fullData.slice(start, end + 1);
        const { ctx: upCtx } = makeCtx();
        void workerFetch(
            new Request(frame.upload_url, {
              method: "POST",
              headers: makeProducerHeaders({
                token: frame.token,
                status: 206,
                contentLength: slice.byteLength,
                fileSize: totalSize,
                mtimeMs: 1700000000000,
                fileName: "big.bin",
                contentRange: `bytes ${start}-${end}/${totalSize}`,
              }),
              body: slice,
            }),
            testEnv,
            upCtx,
          )
          .catch(() => undefined);
      }
    })();

    const res = await streamSharedFile({
      request: req,
      env: testEnv,
      ctx,
      hub: hubStub(),
      hubId: HUB_INSTANCE_NAME,
      botId: "bot_chunk",
      file,
      method: "GET",
      chunkBytes,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(totalSize));

    const got = new Uint8Array(await res.arrayBuffer());
    await responder;
    await flush();
    expect(seenRanges).toEqual([
      { start: 0, end: 65535 },
      { start: 65536, end: 131071 },
      { start: 131072, end: 163839 },
    ]);
    expect(got).toEqual(fullData);
    node.close();
  });
});
