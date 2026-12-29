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
import { PERMISSIONS_POLICY } from "./http/artifact-frame";
import { LOCKDOWN_CSP, LOCKDOWN_SCRIPT, stripBlockedTags } from "./http/artifact-lockdown";
import { normalizeHost } from "./http/security";

/** Bounded chunk size (64 MiB) safely below Cloudflare's 100 MiB inbound POST limit. */
export const FILE_RELAY_CHUNK_BYTES = 64 * 1024 * 1024;
/** Upper bound for buffered, lockdown-rewritten HTML previews. */
export const MAX_FILE_PREVIEW_BYTES = 4 * 1024 * 1024;

export const FILE_RELAY_UPLOAD_PREFIX = "/api/relay/upload/";
const REQ_ID_PATTERN = /^fr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/;
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** Opaque-origin sandbox CSP for `/api/bots/:botId/files/:fileId/preview` (matches HTML artifacts). */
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
  "webrtc 'block'",
  ...LOCKDOWN_CSP,
].join("; ");

const SAFE_TEXT_CHARSET_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

const SAFE_INLINE_EXACT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  ...SAFE_TEXT_CHARSET_MIMES,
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
 * Evaluates RFC 9110 §13.1.5 `If-Range` against the live file's strong ETag
 * and Last-Modified HTTP-date (exact whole-second equality).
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
  // RFC 9110 §13.1.5 requires exact equality with Last-Modified HTTP-date.
  return Math.floor(mtimeMs / 1000) * 1000 === parsedDate;
}

export function normalizeMimeType(raw: string | null | undefined): string {
  const base = (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) {
    return "application/octet-stream";
  }
  return base;
}

function formatContentTypeHeader(raw: string | null | undefined, fallback: string): string {
  const source = raw || fallback;
  const base = normalizeMimeType(source);
  if (SAFE_TEXT_CHARSET_MIMES.has(base)) {
    const charsetMatch = /;\s*charset\s*=\s*"?([A-Za-z0-9._-]+)"?/i.exec(source);
    const charset = charsetMatch?.[1] ?? "utf-8";
    return `${base}; charset=${charset}`;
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
  const rawMime = input.upstream.get("content-type") || input.file.mime;
  const baseMime = normalizeMimeType(rawMime);
  const contentTypeHeader = formatContentTypeHeader(rawMime, input.file.mime);
  const inlineAllowed = !input.forceDownload && isSafeInlineMime(baseMime);
  const isPdfInline = inlineAllowed && baseMime === "application/pdf";
  const fileName = sanitizeFileName(
    input.upstream.get(FILE_RELAY_HEADERS.name),
    input.file.name,
  );
  const upstreamMtime = input.upstream.get(FILE_RELAY_HEADERS.mtime);
  const upstreamSize = input.upstream.get(FILE_RELAY_HEADERS.size);
  const mtimeMs =
    upstreamMtime !== null && /^\d+$/.test(upstreamMtime)
      ? Number(upstreamMtime)
      : input.file.mtimeMs;
  const totalSize =
    upstreamSize !== null && /^\d+$/.test(upstreamSize)
      ? Number(upstreamSize)
      : input.file.size;

  headers.set("content-type", contentTypeHeader);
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
  // Omit `object-src 'none'` on verified inline PDF responses so built-in
  // browser PDF viewers inside iframes do not render blank.
  headers.set(
    "content-security-policy",
    isPdfInline
      ? "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox",
  );
  return { headers, isPdfInline };
}

function rangeNotSatisfiableResponse(size: number): Response {
  return Response.json(
    { error: { code: "range_not_satisfiable", message: "Requested byte range is out of bounds." } },
    {
      status: 416,
      headers: {
        "content-range": `bytes */${size}`,
        "cache-control": "private, no-store, no-transform",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

function resolveByteRange(
  totalSize: number,
  range: FileRange,
): { start: number; end: number; length: number; contentRange: string } | null {
  if (totalSize === 0) return null;
  if (range.suffix !== undefined) {
    if (range.suffix <= 0) return null;
    const length = Math.min(range.suffix, totalSize);
    const start = totalSize - length;
    const end = totalSize - 1;
    return { start, end, length, contentRange: `bytes ${start}-${end}/${totalSize}` };
  }
  if (range.start === undefined || range.start >= totalSize) return null;
  const end =
    range.end !== undefined ? Math.min(range.end, totalSize - 1) : totalSize - 1;
  if (end < range.start) return null;
  return {
    start: range.start,
    end,
    length: end - range.start + 1,
    contentRange: `bytes ${range.start}-${end}/${totalSize}`,
  };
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

type FileRelayStub = DurableObjectStub<
  Env["FILE_RELAY"] extends DurableObjectNamespace<infer T> ? T : never
>;

interface SingleTransferResult {
  response: Response;
  reqId: string;
  relayStub: FileRelayStub;
  detachAbort: () => void;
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
      detachAbort: () => undefined,
      response: Response.json(
        { error: { code: started.code, message: started.error } },
        { status: started.status, headers: { "cache-control": "no-store, no-transform" } },
      ),
    };
  }

  const consumeSignal = input.signal ?? input.request.signal;
  let detached = false;
  let resolveAbortWatch!: () => void;
  const abortWatch = new Promise<void>((resolve) => {
    resolveAbortWatch = resolve;
  });
  const onAbort = () => {
    input.ctx.waitUntil(relayStub.abort().catch(() => undefined));
    resolveAbortWatch();
  };
  const detachAbort = () => {
    if (detached) return;
    detached = true;
    consumeSignal.removeEventListener("abort", onAbort);
    resolveAbortWatch();
  };
  consumeSignal.addEventListener("abort", onAbort, { once: true });
  input.ctx.waitUntil(abortWatch);

  if (consumeSignal.aborted) {
    onAbort();
  }

  let response: Response;
  try {
    response = await relayStub.fetch(
      new Request("https://file-relay/consume", {
        method: input.method,
        signal: consumeSignal,
      }),
    );
  } catch (error) {
    detachAbort();
    if (consumeSignal.aborted) {
      input.ctx.waitUntil(relayStub.abort().catch(() => undefined));
      return {
        reqId,
        relayStub,
        detachAbort,
        response: Response.json(
          { error: { code: "transfer_cancelled", message: "File transfer was cancelled." } },
          { status: 499, headers: { "cache-control": "no-store, no-transform" } },
        ),
      };
    }
    throw error;
  }
  if (!response.ok || input.method === "HEAD") {
    detachAbort();
  }
  return { reqId, relayStub, response, detachAbort };
}

function parseContentRangeHeader(
  raw: string | null,
): { start: number; end: number; total: number } | null {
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

function parseLiveMetaFromHeaders(
  upstream: Headers,
  fallback: StoredSharedFile,
): { size: number; mtimeMs: number } {
  const rawSize = upstream.get(FILE_RELAY_HEADERS.size);
  const rawMtime = upstream.get(FILE_RELAY_HEADERS.mtime);
  const size =
    rawSize !== null && /^\d+$/.test(rawSize) ? Number(rawSize) : fallback.size;
  const mtimeMs =
    rawMtime !== null && /^\d+$/.test(rawMtime) ? Number(rawMtime) : fallback.mtimeMs;
  return { size, mtimeMs };
}

function isEmptyFile416(response: Response): boolean {
  return (
    response.status === 416 &&
    response.headers.get("content-range")?.trim() === "bytes */0"
  );
}

/** Keeps `request.signal` bound for the entire lifetime of a single streamed body. */
function trackSingleBodyLifetime(
  body: ReadableStream<Uint8Array> | null,
  contentLength: number,
  ctx: ExecutionContext,
  relayStub: FileRelayStub,
  detachAbort: () => void,
): ReadableStream<Uint8Array> | null {
  if (!body) {
    detachAbort();
    return null;
  }
  const { readable, writable } = new FixedLengthStream(contentLength);
  const done = body
    .pipeTo(writable)
    .catch((err) => {
      void writable.abort(err).catch(() => undefined);
      void relayStub.abort().catch(() => undefined);
    })
    .finally(() => {
      detachAbort();
    });
  ctx.waitUntil(done);
  return readable;
}

function logTransferTelemetry(payload: {
  fileId: string;
  reqId: string;
  status: number | "error";
  bytes: number;
  range: FileRange | null;
  chunks: number;
  durationMs: number;
  reason?: string;
}): void {
  console.log(JSON.stringify({ event: "file_relay.transfer", ...payload }));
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

async function streamBoundedFullFromStart(
  options: StreamSharedFileOptions,
  chunkBytes: number,
): Promise<Response> {
  return streamSharedFile({
    ...options,
    rawRangeHeader: null,
    rawIfRangeHeader: null,
    chunkBytes,
  });
}

export async function streamSharedFile(options: StreamSharedFileOptions): Promise<Response> {
  const startedAt = Date.now();
  const chunkBytes = Math.max(1024, options.chunkBytes ?? FILE_RELAY_CHUNK_BYTES);
  const parsedRange = parseRangeHeader(options.rawRangeHeader ?? null);
  const hasIfRange = Boolean(options.rawIfRangeHeader?.trim());

  // L1: Any suffix range on a 0-byte stored file is immediately 416 (never send end: -1).
  if (options.file.size === 0 && parsedRange?.suffix !== undefined) {
    return rangeNotSatisfiableResponse(0);
  }

  // M3: HEAD always probes with a bounded 1-byte range (or no range for 0-byte files).
  if (options.method === "HEAD") {
    if (options.file.size === 0 && parsedRange) {
      return rangeNotSatisfiableResponse(0);
    }
    const probeRange: FileRange | undefined =
      options.file.size > 0 ? { start: 0, end: 0 } : undefined;
    const transfer = await runSingleRelayTransfer({
      request: options.request,
      env: options.env,
      ctx: options.ctx,
      hub: options.hub,
      hubId: options.hubId,
      botId: options.botId,
      file: options.file,
      method: "HEAD",
      ...(probeRange ? { range: probeRange } : {}),
      timeoutMs: options.timeoutMs,
    });
    if (!transfer.response.ok) {
      // File shrank to 0 bytes since share_file.
      if (isEmptyFile416(transfer.response) && !parsedRange) {
        const { headers } = sanitizeRelayResponseHeaders({
          upstream: transfer.response.headers,
          file: { ...options.file, size: 0 },
          forceDownload: options.forceDownload ?? false,
          status: 200,
          contentLength: 0,
          contentRange: null,
        });
        logTransferTelemetry({
          fileId: options.file.fileId,
          reqId: transfer.reqId,
          status: 200,
          bytes: 0,
          range: null,
          chunks: 1,
          durationMs: Date.now() - startedAt,
        });
        return new Response(null, { status: 200, headers });
      }
      return transfer.response;
    }

    const liveMeta = parseLiveMetaFromHeaders(transfer.response.headers, options.file);
    const liveEtag = formatFileEtag(options.file.fileId, liveMeta.mtimeMs, liveMeta.size);
    const rangeApplies =
      parsedRange !== null &&
      ifRangeMatches(options.rawIfRangeHeader ?? null, liveEtag, liveMeta.mtimeMs);
    if (rangeApplies && parsedRange) {
      const resolved = resolveByteRange(liveMeta.size, parsedRange);
      if (!resolved) {
        return rangeNotSatisfiableResponse(liveMeta.size);
      }
      const { headers } = sanitizeRelayResponseHeaders({
        upstream: transfer.response.headers,
        file: { ...options.file, size: liveMeta.size, mtimeMs: liveMeta.mtimeMs },
        forceDownload: options.forceDownload ?? false,
        status: 206,
        contentLength: resolved.length,
        contentRange: resolved.contentRange,
      });
      logTransferTelemetry({
        fileId: options.file.fileId,
        reqId: transfer.reqId,
        status: 206,
        bytes: resolved.length,
        range: parsedRange,
        chunks: 1,
        durationMs: Date.now() - startedAt,
      });
      return new Response(null, { status: 206, headers });
    }

    const { headers } = sanitizeRelayResponseHeaders({
      upstream: transfer.response.headers,
      file: { ...options.file, size: liveMeta.size, mtimeMs: liveMeta.mtimeMs },
      forceDownload: options.forceDownload ?? false,
      status: 200,
      contentLength: liveMeta.size,
      contentRange: null,
    });
    logTransferTelemetry({
      fileId: options.file.fileId,
      reqId: transfer.reqId,
      status: 200,
      bytes: liveMeta.size,
      range: null,
      chunks: 1,
      durationMs: Date.now() - startedAt,
    });
    return new Response(null, { status: 200, headers });
  }

  // Single bounded closed range (<= chunkBytes) or bounded suffix range (<= chunkBytes).
  const isBoundedClosed =
    parsedRange !== null &&
    parsedRange.start !== undefined &&
    parsedRange.end !== undefined &&
    parsedRange.end - parsedRange.start + 1 <= chunkBytes;
  const isBoundedSuffix =
    parsedRange !== null &&
    parsedRange.suffix !== undefined &&
    parsedRange.suffix <= chunkBytes;

  if (isBoundedClosed || isBoundedSuffix) {
    // M4: Never enforce share-time mtime on the first request; inspect live metadata instead.
    const transfer = await runSingleRelayTransfer({
      request: options.request,
      env: options.env,
      ctx: options.ctx,
      hub: options.hub,
      hubId: options.hubId,
      botId: options.botId,
      file: options.file,
      method: "GET",
      range: parsedRange!,
      timeoutMs: options.timeoutMs,
    });
    if (!transfer.response.ok) {
      return transfer.response;
    }
    const liveMeta = parseLiveMetaFromHeaders(transfer.response.headers, options.file);
    const liveEtag = formatFileEtag(options.file.fileId, liveMeta.mtimeMs, liveMeta.size);
    if (hasIfRange && !ifRangeMatches(options.rawIfRangeHeader ?? null, liveEtag, liveMeta.mtimeMs)) {
      transfer.detachAbort();
      await transfer.response.body?.cancel().catch(() => undefined);
      return streamBoundedFullFromStart(options, chunkBytes);
    }
    const contentLength =
      parseSafeNonNegativeInt(transfer.response.headers.get("content-length") ?? "") ?? 0;
    const contentRange = transfer.response.headers.get("content-range");
    const { headers } = sanitizeRelayResponseHeaders({
      upstream: transfer.response.headers,
      file: { ...options.file, size: liveMeta.size, mtimeMs: liveMeta.mtimeMs },
      forceDownload: options.forceDownload ?? false,
      status: transfer.response.status,
      contentLength,
      contentRange,
    });
    logTransferTelemetry({
      fileId: options.file.fileId,
      reqId: transfer.reqId,
      status: transfer.response.status,
      bytes: contentLength,
      range: parsedRange,
      chunks: 1,
      durationMs: Date.now() - startedAt,
    });
    const trackedBody = trackSingleBodyLifetime(
      transfer.response.body,
      contentLength,
      options.ctx,
      transfer.relayStub,
      transfer.detachAbort,
    );
    return new Response(trackedBody, {
      status: transfer.response.status,
      headers,
    });
  }

  // M3: ALL unbounded GETs (full file, open-ended range, large closed/suffix)
  // always request a bounded first chunk (<= chunkBytes) to discover live size/mtime safely.
  const firstStart =
    parsedRange?.suffix !== undefined
      ? Math.max(0, options.file.size - parsedRange.suffix)
      : (parsedRange?.start ?? 0);
  const requestedEnd =
    parsedRange?.suffix !== undefined
      ? options.file.size - 1
      : parsedRange?.end;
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
    timeoutMs: options.timeoutMs,
  });

  if (!first.response.ok) {
    // Full GET against a 0-byte file (or file that shrank to 0 bytes).
    if (isEmptyFile416(first.response) && !parsedRange) {
      const { headers } = sanitizeRelayResponseHeaders({
        upstream: first.response.headers,
        file: { ...options.file, size: 0 },
        forceDownload: options.forceDownload ?? false,
        status: 200,
        contentLength: 0,
        contentRange: null,
      });
      logTransferTelemetry({
        fileId: options.file.fileId,
        reqId: first.reqId,
        status: 200,
        bytes: 0,
        range: null,
        chunks: 1,
        durationMs: Date.now() - startedAt,
      });
      return new Response(null, { status: 200, headers });
    }
    return first.response;
  }

  const firstRange = parseContentRangeHeader(first.response.headers.get("content-range"));
  if (!firstRange) {
    first.detachAbort();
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
  const liveEtag = formatFileEtag(options.file.fileId, liveMtime, liveTotal);

  // M4 + L5: Evaluate If-Range against the LIVE ETag / HTTP-date (exact equality).
  let serveAsRange = parsedRange !== null;
  if (
    serveAsRange &&
    hasIfRange &&
    !ifRangeMatches(options.rawIfRangeHeader ?? null, liveEtag, liveMtime)
  ) {
    if (firstRange.start > 0) {
      first.detachAbort();
      await first.response.body?.cancel().catch(() => undefined);
      return streamBoundedFullFromStart(options, chunkBytes);
    }
    // We already have chunk 0 starting at byte 0; reuse it as a full 200 response!
    serveAsRange = false;
  }

  const targetEnd =
    serveAsRange && requestedEnd !== undefined
      ? Math.min(requestedEnd, liveTotal - 1)
      : liveTotal - 1;
  const totalSpanLength = targetEnd - firstRange.start + 1;
  const outStatus = serveAsRange ? 206 : 200;
  const outContentRange = serveAsRange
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
    logTransferTelemetry({
      fileId: options.file.fileId,
      reqId: first.reqId,
      status: outStatus,
      bytes: totalSpanLength,
      range: serveAsRange ? parsedRange : null,
      chunks: 1,
      durationMs: Date.now() - startedAt,
    });
    const trackedBody = trackSingleBodyLifetime(
      first.response.body,
      totalSpanLength,
      options.ctx,
      first.relayStub,
      first.detachAbort,
    );
    return new Response(trackedBody, { status: outStatus, headers });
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
    let activeDetach = first.detachAbort;
    try {
      if (first.response.body) {
        await first.response.body.pipeTo(writable, {
          preventClose: true,
          signal: pumpAbort.signal,
        });
      }
      activeDetach();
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
          // Pin subsequent chunks to the live mtime/size returned by chunk 1.
          expectedMtimeMs: liveMtime,
          expectedSize: liveTotal,
          signal: pumpAbort.signal,
          timeoutMs: options.timeoutMs,
        });
        activeStub = next.relayStub;
        activeDetach = next.detachAbort;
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
        activeDetach();
        cursor = nextEnd + 1;
      }
      const writer = writable.getWriter();
      await writer.close();
      logTransferTelemetry({
        fileId: options.file.fileId,
        reqId: first.reqId,
        status: outStatus,
        bytes: totalSpanLength,
        range: serveAsRange ? parsedRange : null,
        chunks: chunkCount,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "stream_error";
      logTransferTelemetry({
        fileId: options.file.fileId,
        reqId: first.reqId,
        status: "error",
        bytes: totalSpanLength,
        range: serveAsRange ? parsedRange : null,
        chunks: chunkCount,
        durationMs: Date.now() - startedAt,
        reason,
      });
      await activeStub.abort().catch(() => undefined);
      await writable.abort(error).catch(() => undefined);
    } finally {
      activeDetach();
      options.request.signal.removeEventListener("abort", onClientAbort);
    }
  })();

  options.ctx.waitUntil(pump);
  return new Response(readable, { status: outStatus, headers });
}

function injectLockdownScript(sanitizedHtml: string): string {
  const headOpen = /<head\b[^>]*>/i.exec(sanitizedHtml);
  if (headOpen && headOpen.index !== undefined) {
    const insertAt = headOpen.index + headOpen[0].length;
    return `${sanitizedHtml.slice(0, insertAt)}<script>${LOCKDOWN_SCRIPT}</script>${sanitizedHtml.slice(insertAt)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(sanitizedHtml);
  if (doctype) {
    const insertAt = doctype[0].length;
    return `${sanitizedHtml.slice(0, insertAt)}<head><script>${LOCKDOWN_SCRIPT}</script></head>${sanitizedHtml.slice(insertAt)}`;
  }
  return `<!doctype html><head><script>${LOCKDOWN_SCRIPT}</script></head>${sanitizedHtml}`;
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
  maxPreviewBytes?: number;
  timeoutMs?: number;
}): Promise<Response> {
  const mime = normalizeMimeType(options.file.mime);
  if (options.file.kind !== "html" && mime !== "text/html" && mime !== "application/xhtml+xml") {
    return Response.json(
      { error: { code: "preview_unsupported", message: "preview is only available for HTML files" } },
      { status: 415, headers: { "cache-control": "no-store, no-transform" } },
    );
  }
  const maxBytes = options.maxPreviewBytes ?? MAX_FILE_PREVIEW_BYTES;
  if (options.file.size > maxBytes) {
    return Response.json(
      {
        error: {
          code: "preview_too_large",
          message: "This HTML file is too large to preview inline. Download it to view.",
        },
      },
      { status: 413, headers: { "cache-control": "no-store, no-transform" } },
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
  const contentLength =
    parseSafeNonNegativeInt(streamed.headers.get("content-length") ?? "") ?? 0;
  if (contentLength > maxBytes) {
    await streamed.body?.cancel().catch(() => undefined);
    return Response.json(
      {
        error: {
          code: "preview_too_large",
          message: "This HTML file is too large to preview inline. Download it to view.",
        },
      },
      { status: 413, headers: { "cache-control": "no-store, no-transform" } },
    );
  }

  // Buffer up to maxBytes so we can neutralize blocked tags and inject LOCKDOWN_SCRIPT.
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (streamed.body) {
    const reader = streamed.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return Response.json(
              {
                error: {
                  code: "preview_too_large",
                  message: "This HTML file is too large to preview inline. Download it to view.",
                },
              },
              { status: 413, headers: { "cache-control": "no-store, no-transform" } },
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const rawHtml = new TextDecoder("utf-8", { fatal: false }).decode(combined);
  const hardenedHtml = injectLockdownScript(stripBlockedTags(rawHtml));
  const hardenedBytes = new TextEncoder().encode(hardenedHtml);

  const headers = new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("content-security-policy", FILE_PREVIEW_CSP);
  headers.set("permissions-policy", PERMISSIONS_POLICY);
  headers.set("cache-control", "private, no-store, no-transform");
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-dns-prefetch-control", "off");
  headers.set("content-length", String(hardenedBytes.byteLength));
  return new Response(hardenedBytes, {
    status: 200,
    headers,
  });
}
