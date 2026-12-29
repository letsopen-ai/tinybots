import type { FileRange } from "@tinybots/protocol";
import { randomBase64Url } from "./auth/crypto";
import type { StoredSharedFile } from "./bot/stored-files";
import type { Env } from "./env";
import {
  DEFAULT_RELAY_WAIT_TIMEOUT_MS,
  FILE_RELAY_HEADERS,
  extractBearerToken,
  formatFileEtag,
} from "./file-relay-do";
import { normalizeHost } from "./http/security";

/** Bounded chunk size (64 MiB) safely below Cloudflare's 100 MiB inbound POST limit. */
export const FILE_RELAY_CHUNK_BYTES = 64 * 1024 * 1024;

export const FILE_RELAY_UPLOAD_PREFIX = "/api/relay/upload/";
const REQ_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/;
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** Opaque-origin sandbox CSP for `/api/bots/:botId/files/:fileId/preview`. */
export const FILE_PREVIEW_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

const SAFE_INLINE_EXACT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

const SAFE_MEDIA_TYPE_PATTERN = /^(audio|video)\/[a-z0-9.+-]+$/;

export type StartFileFetchResult =
  | { ok: true }
  | { ok: false; status: 404 | 501 | 503; code: string; error: string };

export interface FileRelayHubRpc {
  startFileFetch(input: {
    machineId: string;
    reqId: string;
    fileId: string;
    uploadUrl: string;
    token: string;
    range?: FileRange;
  }): Promise<StartFileFetchResult>;
  cancelFileFetch(reqId: string): Promise<void>;
  getMachineFileRelayStatus(
    machineId: string,
  ): Promise<{ online: boolean; fileRelay: boolean }>;
}

export function isValidRelayReqId(reqId: string): boolean {
  return REQ_ID_PATTERN.test(reqId);
}

export function buildRelayUploadUrl(request: Request, env: Env, reqId: string): string {
  const publicHost = normalizeHost(env.PUBLIC_HOST);
  const origin = publicHost ? `https://${publicHost}` : new URL(request.url).origin;
  return `${origin}${FILE_RELAY_UPLOAD_PREFIX}${encodeURIComponent(reqId)}`;
}

function parseSafeNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Strictly parses a single RFC 9110 `bytes=` Range header.
 * Returns `null` when absent or malformed/multi-range (ignored per RFC 9110).
 */
export function parseRangeHeader(raw: string | null): FileRange | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(",")) return null;
  const match = RANGE_PATTERN.exec(trimmed);
  if (!match) return null;
  const startRaw = match[1]!;
  const endRaw = match[2]!;
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    const suffix = parseSafeNonNegativeInt(endRaw);
    if (suffix === null || suffix <= 0) return null;
    return { suffix };
  }
  const start = parseSafeNonNegativeInt(startRaw);
  if (start === null) return null;
  if (endRaw === "") {
    return { start };
  }
  const end = parseSafeNonNegativeInt(endRaw);
  if (end === null || end < start) return null;
  return { start, end };
}

/**
 * Evaluates RFC 9110 `If-Range` against the file's strong ETag and Last-Modified.
 * Returns `true` when the caller's range still applies, `false` to fall back to 200.
 */
export function ifRangeMatches(
  rawIfRange: string | null,
  etag: string,
  mtimeMs: number,
): boolean {
  if (!rawIfRange) return true;
  const value = rawIfRange.trim();
  if (!value) return true;
  // Weak ETags never match If-Range per RFC 9110 §13.1.5.
  if (value.startsWith("W/")) return false;
  if (value.startsWith("\"")) {
    return value === etag;
  }
  if (mtimeMs <= 0) return false;
  const parsedDate = Date.parse(value);
  if (!Number.isFinite(parsedDate)) return false;
  // HTTP-date has 1-second resolution; compare at whole-second granularity.
  return Math.floor(mtimeMs / 1000) * 1000 <= parsedDate;
}

export function normalizeMimeType(raw: string | null | undefined): string {
  const base = (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) {
    return "application/octet-stream";
  }
  return base;
}

/** Allowlist of MIME types safe to render inline on the app origin (excludes HTML/SVG/XML). */
export function isSafeInlineMime(mime: string): boolean {
  const base = normalizeMimeType(mime);
  if (SAFE_INLINE_EXACT_MIMES.has(base)) return true;
  if (SAFE_MEDIA_TYPE_PATTERN.test(base)) {
    return !base.includes("xml") && !base.includes("html") && !base.includes("script");
  }
  return false;
}

/** Safely decodes percent-encoded `X-File-Name` and strips control chars, slashes, and quotes. */
export function sanitizeFileName(raw: string | null | undefined, fallback: string): string {
  let decoded = fallback;
  if (raw) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
  }
  const cleaned = decoded
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\]/g, "_")
    .replace(/["']/g, "")
    .trim();
  const capped = cleaned.slice(0, 200);
  return capped || "download";
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildContentDisposition(disposition: "inline" | "attachment", name: string): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/[";\\]/g, "_") || "download";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(name)}`;
}

export function sanitizeRelayResponseHeaders(input: {
  upstream: Headers;
  file: StoredSharedFile;
  forceDownload: boolean;
  status: number;
  contentLength: number;
  contentRange: string | null;
}): { headers: Headers; isPdfInline: boolean } {
  const headers = new Headers();
  const mime = normalizeMimeType(input.upstream.get("content-type") || input.file.mime);
  const inlineAllowed = !input.forceDownload && isSafeInlineMime(mime);
  const isPdfInline = inlineAllowed && mime === "application/pdf";
  const fileName = sanitizeFileName(
    input.upstream.get(FILE_RELAY_HEADERS.name),
    input.file.name,
  );
  const upstreamMtime = input.upstream.get(FILE_RELAY_HEADERS.mtime);
  const upstreamSize = input.upstream.get(FILE_RELAY_HEADERS.size);
  const mtimeMs = upstreamMtime !== null && /^\d+$/.test(upstreamMtime)
    ? Number(upstreamMtime)
    : input.file.mtimeMs;
  const totalSize = upstreamSize !== null && /^\d+$/.test(upstreamSize)
    ? Number(upstreamSize)
    : input.file.size;

  headers.set("content-type", mime);
  headers.set(
    "content-disposition",
    buildContentDisposition(inlineAllowed ? "inline" : "attachment", fileName),
  );
  headers.set("content-length", String(input.contentLength));
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, no-store, no-transform");
  headers.set("x-content-type-options", "nosniff");
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("etag", formatFileEtag(input.file.fileId, mtimeMs, totalSize));
  if (mtimeMs > 0) {
    headers.set("last-modified", new Date(mtimeMs).toUTCString());
  }
  if (input.contentRange) {
    headers.set("content-range", input.contentRange);
  }
  headers.set(
    "content-security-policy",
    isPdfInline
      ? "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox",
  );
  return { headers, isPdfInline };
}

/** Public node upload endpoint: `POST /api/relay/upload/:reqId` (Bearer token auth inside DO). */
export async function handleRelayUploadPublic(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(FILE_RELAY_UPLOAD_PREFIX)) {
    return null;
  }
  const rest = url.pathname.slice(FILE_RELAY_UPLOAD_PREFIX.length);
  if (!rest || rest.includes("/")) {
    return Response.json(
      { error: { code: "invalid_req_id", message: "invalid relay request id" } },
      { status: 400, headers: { "cache-control": "no-store, no-transform" } },
    );
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        allow: "POST",
        "cache-control": "no-store, no-transform",
      },
    });
  }
  let reqId: string;
  try {
    reqId = decodeURIComponent(rest);
  } catch {
    return Response.json(
      { error: { code: "invalid_req_id", message: "invalid relay request id" } },
      { status: 400, headers: { "cache-control": "no-store, no-transform" } },
    );
  }
  if (!isValidRelayReqId(reqId)) {
    return Response.json(
      { error: { code: "invalid_req_id", message: "invalid relay request id" } },
      { status: 400, headers: { "cache-control": "no-store, no-transform" } },
    );
  }
  // Reject missing Bearer token BEFORE invoking the Durable Object.
  if (!extractBearerToken(request.headers.get("authorization"))) {
    return Response.json(
      { error: { code: "unauthorized", message: "missing bearer token" } },
      { status: 401, headers: { "cache-control": "no-store, no-transform" } },
    );
  }

  const relayStub = env.FILE_RELAY.get(env.FILE_RELAY.idFromName(reqId));
  const internalUrl = new URL("https://file-relay/upload");
  const forward = new Request(internalUrl.toString(), {
    method: "POST",
    headers: request.headers,
    body: request.body,
  });
  return relayStub.fetch(forward);
}

interface SingleTransferResult {
  response: Response;
  reqId: string;
  relayStub: DurableObjectStub<Env["FILE_RELAY"] extends DurableObjectNamespace<infer T> ? T : never>;
}

async function runSingleRelayTransfer(input: {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  hub: FileRelayHubRpc;
  hubId: string;
  botId: string;
  file: StoredSharedFile;
  method: "GET" | "HEAD";
  range?: FileRange;
  expectedMtimeMs?: number;
  expectedSize?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SingleTransferResult> {
  const reqId = `fr_${crypto.randomUUID()}`;
  const token = randomBase64Url(32);
  const uploadUrl = buildRelayUploadUrl(input.request, input.env, reqId);
  const relayStub = input.env.FILE_RELAY.get(input.env.FILE_RELAY.idFromName(reqId));

  await relayStub.register({
    reqId,
    hubId: input.hubId,
    machineId: input.file.machineId,
    fileId: input.file.fileId,
    botId: input.botId,
    token,
    method: input.method,
    ...(input.range ? { expectedRange: input.range } : {}),
    ...(input.expectedMtimeMs !== undefined ? { expectedMtimeMs: input.expectedMtimeMs } : {}),
    ...(input.expectedSize !== undefined ? { expectedSize: input.expectedSize } : {}),
    timeoutMs: input.timeoutMs ?? DEFAULT_RELAY_WAIT_TIMEOUT_MS,
  });

  const started = await input.hub.startFileFetch({
    machineId: input.file.machineId,
    reqId,
    fileId: input.file.fileId,
    uploadUrl,
    token,
    ...(input.range ? { range: input.range } : {}),
  });

  if (!started.ok) {
    input.ctx.waitUntil(relayStub.abort().catch(() => undefined));
    return {
      reqId,
      relayStub,
      response: Response.json(
        { error: { code: started.code, message: started.error } },
        { status: started.status, headers: { "cache-control": "no-store, no-transform" } },
      ),
    };
  }

  const consumeSignal = input.signal ?? input.request.signal;
  const onAbort = () => {
    input.ctx.waitUntil(relayStub.abort().catch(() => undefined));
  };
  consumeSignal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await relayStub.fetch(
      new Request("https://file-relay/consume", {
        method: input.method,
        signal: consumeSignal,
      }),
    );
    return { reqId, relayStub, response };
  } finally {
    consumeSignal.removeEventListener("abort", onAbort);
  }
}

function parseContentRangeHeader(raw: string | null): { start: number; end: number; total: number } | null {
  if (!raw) return null;
  const match = CONTENT_RANGE_PATTERN.exec(raw.trim());
  if (!match) return null;
  const start = parseSafeNonNegativeInt(match[1]!);
  const end = parseSafeNonNegativeInt(match[2]!);
  const total = parseSafeNonNegativeInt(match[3]!);
  if (start === null || end === null || total === null || start > end || end >= total) {
    return null;
  }
  return { start, end, total };
}

function shouldChunkRequest(
  method: "GET" | "HEAD",
  range: FileRange | null,
  knownSize: number,
  chunkBytes: number,
): boolean {
  if (method === "HEAD") return false;
  if (!range) {
    return knownSize > chunkBytes;
  }
  if (range.suffix !== undefined) {
    return range.suffix > chunkBytes;
  }
  if (range.start !== undefined && range.end === undefined) {
    return Math.max(0, knownSize - range.start) > chunkBytes || knownSize > chunkBytes;
  }
  if (range.start !== undefined && range.end !== undefined) {
    return range.end - range.start + 1 > chunkBytes;
  }
  return false;
}

export interface StreamSharedFileOptions {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  hub: FileRelayHubRpc;
  hubId: string;
  botId: string;
  file: StoredSharedFile;
  method: "GET" | "HEAD";
  rawRangeHeader?: string | null;
  rawIfRangeHeader?: string | null;
  forceDownload?: boolean;
  chunkBytes?: number;
  timeoutMs?: number;
}

export async function streamSharedFile(options: StreamSharedFileOptions): Promise<Response> {
  const startedAt = Date.now();
  const chunkBytes = Math.max(1024, options.chunkBytes ?? FILE_RELAY_CHUNK_BYTES);
  const parsedRange = parseRangeHeader(options.rawRangeHeader ?? null);
  const expectedEtag = formatFileEtag(
    options.file.fileId,
    options.file.mtimeMs,
    options.file.size,
  );
  const effectiveRange =
    parsedRange && ifRangeMatches(options.rawIfRangeHeader ?? null, expectedEtag, options.file.mtimeMs)
      ? parsedRange
      : null;

  // Enforce registered mtime_ms whenever serving a ranged request so players never splice versions.
  const initialExpectedMtime = effectiveRange ? options.file.mtimeMs : undefined;

  if (!shouldChunkRequest(options.method, effectiveRange, options.file.size, chunkBytes)) {
    const transfer = await runSingleRelayTransfer({
      request: options.request,
      env: options.env,
      ctx: options.ctx,
      hub: options.hub,
      hubId: options.hubId,
      botId: options.botId,
      file: options.file,
      method: options.method,
      ...(effectiveRange ? { range: effectiveRange } : {}),
      ...(initialExpectedMtime !== undefined ? { expectedMtimeMs: initialExpectedMtime } : {}),
      timeoutMs: options.timeoutMs,
    });
    if (!transfer.response.ok) {
      return transfer.response;
    }
    const contentLength =
      parseSafeNonNegativeInt(transfer.response.headers.get("content-length") ?? "") ?? 0;
    const contentRange = transfer.response.headers.get("content-range");
    const { headers } = sanitizeRelayResponseHeaders({
      upstream: transfer.response.headers,
      file: options.file,
      forceDownload: options.forceDownload ?? false,
      status: transfer.response.status,
      contentLength,
      contentRange,
    });
    console.log(
      JSON.stringify({
        event: "file_relay.transfer",
        fileId: options.file.fileId,
        reqId: transfer.reqId,
        status: transfer.response.status,
        bytes: contentLength,
        range: effectiveRange ?? null,
        chunks: 1,
        durationMs: Date.now() - startedAt,
      }),
    );
    return new Response(options.method === "HEAD" ? null : transfer.response.body, {
      status: transfer.response.status,
      headers,
    });
  }

  // Multi-chunk transfer for unbounded large files (keeps every inbound POST <= chunkBytes).
  const firstStart =
    effectiveRange?.suffix !== undefined
      ? Math.max(0, options.file.size - effectiveRange.suffix)
      : (effectiveRange?.start ?? 0);
  const requestedEnd =
    effectiveRange?.suffix !== undefined
      ? options.file.size - 1
      : effectiveRange?.end;
  const firstEnd =
    requestedEnd !== undefined
      ? Math.min(firstStart + chunkBytes - 1, requestedEnd)
      : firstStart + chunkBytes - 1;

  const first = await runSingleRelayTransfer({
    request: options.request,
    env: options.env,
    ctx: options.ctx,
    hub: options.hub,
    hubId: options.hubId,
    botId: options.botId,
    file: options.file,
    method: "GET",
    range: { start: firstStart, end: firstEnd },
    ...(initialExpectedMtime !== undefined ? { expectedMtimeMs: initialExpectedMtime } : {}),
    timeoutMs: options.timeoutMs,
  });

  if (!first.response.ok) {
    return first.response;
  }

  const firstRange = parseContentRangeHeader(first.response.headers.get("content-range"));
  if (!firstRange) {
    await first.response.body?.cancel().catch(() => undefined);
    return Response.json(
      { error: { code: "invalid_relay_headers", message: "Missing content range on chunk." } },
      { status: 502, headers: { "cache-control": "no-store, no-transform" } },
    );
  }

  const liveTotal = firstRange.total;
  const rawLiveMtime = first.response.headers.get(FILE_RELAY_HEADERS.mtime);
  const liveMtime =
    rawLiveMtime !== null && /^\d+$/.test(rawLiveMtime)
      ? Number(rawLiveMtime)
      : options.file.mtimeMs;
  const targetEnd =
    requestedEnd !== undefined ? Math.min(requestedEnd, liveTotal - 1) : liveTotal - 1;
  const totalSpanLength = targetEnd - firstRange.start + 1;
  const outStatus = effectiveRange ? 206 : 200;
  const outContentRange = effectiveRange
    ? `bytes ${firstRange.start}-${targetEnd}/${liveTotal}`
    : null;

  const { headers } = sanitizeRelayResponseHeaders({
    upstream: first.response.headers,
    file: { ...options.file, size: liveTotal, mtimeMs: liveMtime },
    forceDownload: options.forceDownload ?? false,
    status: outStatus,
    contentLength: totalSpanLength,
    contentRange: outContentRange,
  });

  if (firstRange.end >= targetEnd) {
    console.log(
      JSON.stringify({
        event: "file_relay.transfer",
        fileId: options.file.fileId,
        reqId: first.reqId,
        status: outStatus,
        bytes: totalSpanLength,
        range: effectiveRange ?? null,
        chunks: 1,
        durationMs: Date.now() - startedAt,
      }),
    );
    return new Response(first.response.body, { status: outStatus, headers });
  }

  const { readable, writable } = new FixedLengthStream(totalSpanLength);
  const pumpAbort = new AbortController();
  const onClientAbort = () => {
    pumpAbort.abort(new Error("client_aborted"));
  };
  options.request.signal.addEventListener("abort", onClientAbort, { once: true });

  const pump = (async () => {
    let chunkCount = 1;
    let activeStub = first.relayStub;
    try {
      if (first.response.body) {
        await first.response.body.pipeTo(writable, {
          preventClose: true,
          signal: pumpAbort.signal,
        });
      }
      let cursor = firstRange.end + 1;
      while (cursor <= targetEnd) {
        if (pumpAbort.signal.aborted) {
          throw new Error("client_aborted");
        }
        const nextEnd = Math.min(cursor + chunkBytes - 1, targetEnd);
        const next = await runSingleRelayTransfer({
          request: options.request,
          env: options.env,
          ctx: options.ctx,
          hub: options.hub,
          hubId: options.hubId,
          botId: options.botId,
          file: options.file,
          method: "GET",
          range: { start: cursor, end: nextEnd },
          expectedMtimeMs: liveMtime,
          expectedSize: liveTotal,
          signal: pumpAbort.signal,
          timeoutMs: options.timeoutMs,
        });
        activeStub = next.relayStub;
        chunkCount += 1;
        if (!next.response.ok || next.response.status !== 206) {
          await next.response.body?.cancel().catch(() => undefined);
          throw new Error(`chunk_failed_${next.response.status}`);
        }
        const nextRange = parseContentRangeHeader(next.response.headers.get("content-range"));
        if (
          !nextRange ||
          nextRange.start !== cursor ||
          nextRange.end !== nextEnd ||
          nextRange.total !== liveTotal
        ) {
          await next.response.body?.cancel().catch(() => undefined);
          throw new Error("chunk_range_mismatch");
        }
        if (next.response.body) {
          await next.response.body.pipeTo(writable, {
            preventClose: true,
            signal: pumpAbort.signal,
          });
        }
        cursor = nextEnd + 1;
      }
      const writer = writable.getWriter();
      await writer.close();
      console.log(
        JSON.stringify({
          event: "file_relay.transfer",
          fileId: options.file.fileId,
          reqId: first.reqId,
          status: outStatus,
          bytes: totalSpanLength,
          range: effectiveRange ?? null,
          chunks: chunkCount,
          durationMs: Date.now() - startedAt,
        }),
      );
    } catch (error) {
      await activeStub.abort().catch(() => undefined);
      await writable.abort(error).catch(() => undefined);
    } finally {
      options.request.signal.removeEventListener("abort", onClientAbort);
    }
  })();

  options.ctx.waitUntil(pump);
  return new Response(readable, { status: outStatus, headers });
}

export async function streamSharedFilePreview(options: {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  hub: FileRelayHubRpc;
  hubId: string;
  botId: string;
  file: StoredSharedFile;
  chunkBytes?: number;
  timeoutMs?: number;
}): Promise<Response> {
  const mime = normalizeMimeType(options.file.mime);
  if (options.file.kind !== "html" && mime !== "text/html" && mime !== "application/xhtml+xml") {
    return Response.json(
      { error: { code: "preview_unsupported", message: "preview is only available for HTML files" } },
      { status: 415, headers: { "cache-control": "no-store, no-transform" } },
    );
  }
  const streamed = await streamSharedFile({
    ...options,
    method: "GET",
    forceDownload: false,
  });
  if (!streamed.ok) {
    return streamed;
  }
  const headers = new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("content-security-policy", FILE_PREVIEW_CSP);
  headers.set("cache-control", "private, no-store, no-transform");
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-dns-prefetch-control", "off");
  const contentLength = streamed.headers.get("content-length");
  if (contentLength) {
    headers.set("content-length", contentLength);
  }
  return new Response(streamed.body, {
    status: 200,
    headers,
  });
}
