import { DurableObject } from "cloudflare:workers";
import type { FileErrorCode, FileRange } from "@tinybots/protocol";
import type { Env } from "./env";

export const DEFAULT_RELAY_WAIT_TIMEOUT_MS = 20_000;
const DEFAULT_CONSUME_HANDOFF_TIMEOUT_MS = 5_000;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

export const FILE_RELAY_HEADERS = {
  size: "x-file-size",
  name: "x-file-name",
  status: "x-file-status",
  mtime: "x-file-mtime",
  contentRange: "x-content-range",
} as const;

export interface RegisterFileRelayInput {
  reqId: string;
  hubId: string;
  machineId: string;
  fileId: string;
  botId: string;
  token: string;
  method: "GET" | "HEAD";
  expectedRange?: FileRange;
  expectedMtimeMs?: number;
  expectedSize?: number;
  timeoutMs?: number;
}

export interface FileErrorPayload {
  code: FileErrorCode;
  size?: number;
}

interface RelaySession {
  reqId: string;
  hubId: string;
  machineId: string;
  fileId: string;
  botId: string;
  tokenDigest: Uint8Array<ArrayBuffer>;
  method: "GET" | "HEAD";
  expectedRange?: FileRange;
  expectedMtimeMs?: number;
  expectedSize?: number;
}

interface HubCancelRpc {
  cancelFileFetch(reqId: string): Promise<void>;
  finishFileFetch(reqId: string): Promise<void>;
}

const textEncoder = new TextEncoder();

export function formatFileEtag(fileId: string, mtimeMs: number, size: number): string {
  const safeId = fileId.replace(/[^A-Za-z0-9._-]/g, "");
  return `"${safeId}-${Math.trunc(mtimeMs)}-${Math.trunc(size)}"`;
}

export function extractBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match) return null;
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

async function sha256Digest(value: string): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return new Uint8Array(digest);
}

/** Fixed-length constant-time comparison via SHA-256 digests + `crypto.subtle.timingSafeEqual`. */
export async function timingSafeTokenDigestEqual(
  expectedDigest: Uint8Array<ArrayBuffer>,
  presentedToken: string,
): Promise<boolean> {
  const presentedDigest = await sha256Digest(presentedToken);
  if (expectedDigest.byteLength !== presentedDigest.byteLength) {
    return false;
  }
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(expectedDigest, presentedDigest);
  }
  let diff = 0;
  for (let i = 0; i < expectedDigest.byteLength; i += 1) {
    diff |= expectedDigest[i]! ^ presentedDigest[i]!;
  }
  return diff === 0;
}

function parseNonNegativeSafeInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function relayErrorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store, no-transform");
  headers.set("x-content-type-options", "nosniff");
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers });
}

export function mapFileErrorToResponse(code: FileErrorCode, size?: number): Response {
  switch (code) {
    case "not_found":
      return relayErrorResponse(404, "file_not_found", "Shared file not found.");
    case "forbidden":
      return relayErrorResponse(
        403,
        "file_forbidden",
        "Access to this shared file is not allowed on this computer.",
      );
    case "revoked":
      return relayErrorResponse(403, "file_revoked", "This shared file has been revoked.");
    case "range_not_satisfiable": {
      const hasValidSize =
        typeof size === "number" && Number.isSafeInteger(size) && size >= 0;
      return relayErrorResponse(
        416,
        "range_not_satisfiable",
        "Requested byte range is out of bounds.",
        hasValidSize ? { "content-range": `bytes */${size}` } : undefined,
      );
    }
    case "invalid_url":
      return relayErrorResponse(
        502,
        "file_relay_error",
        "File relay could not reach the computer.",
      );
    case "io_error":
      return relayErrorResponse(
        502,
        "file_read_error",
        "Could not read the shared file from the computer.",
      );
  }
}

interface ValidatedProducerHeaders {
  status: 200 | 206;
  contentLength: number;
  fileSize: number;
  mtimeMs: number;
  contentType: string;
  fileName: string | null;
  contentRange: string | null;
}

type ValidationResult =
  | { ok: true; headers: ValidatedProducerHeaders }
  | { ok: false; producerStatus: number; consumerResponse: Response };

function validateProducerHeaders(
  headers: Headers,
  session: RelaySession,
): ValidationResult {
  const rawStatus = headers.get(FILE_RELAY_HEADERS.status)?.trim() ?? "";
  if (rawStatus !== "200" && rawStatus !== "206") {
    return {
      ok: false,
      producerStatus: 400,
      consumerResponse: relayErrorResponse(
        502,
        "invalid_relay_headers",
        "Invalid response status from computer.",
      ),
    };
  }
  const status = rawStatus === "206" ? 206 : 200;
  const expectedStatus = session.expectedRange ? 206 : 200;
  if (status !== expectedStatus) {
    return {
      ok: false,
      producerStatus: 400,
      consumerResponse: relayErrorResponse(
        502,
        "invalid_relay_headers",
        "Unexpected response status from computer.",
      ),
    };
  }

  const rawFileSize = headers.get(FILE_RELAY_HEADERS.size);
  const parsedFileSize = rawFileSize !== null ? parseNonNegativeSafeInt(rawFileSize) : null;
  if (rawFileSize !== null && parsedFileSize === null) {
    return {
      ok: false,
      producerStatus: 400,
      consumerResponse: relayErrorResponse(
        502,
        "invalid_relay_headers",
        "Invalid file size from computer.",
      ),
    };
  }

  const rawMtime = headers.get(FILE_RELAY_HEADERS.mtime);
  const parsedMtime = rawMtime !== null ? parseNonNegativeSafeInt(rawMtime) : null;
  if (rawMtime !== null && parsedMtime === null) {
    return {
      ok: false,
      producerStatus: 400,
      consumerResponse: relayErrorResponse(
        502,
        "invalid_relay_headers",
        "Invalid file timestamp from computer.",
      ),
    };
  }

  if (
    session.expectedMtimeMs !== undefined &&
    (parsedMtime === null || parsedMtime !== session.expectedMtimeMs)
  ) {
    return {
      ok: false,
      producerStatus: 409,
      consumerResponse: relayErrorResponse(
        409,
        "file_changed",
        "The file changed on the computer while streaming.",
      ),
    };
  }

  const rawContentLength = headers.get("content-length");
  let contentLength: number;
  if (session.method === "HEAD" && rawContentLength === null) {
    contentLength = parsedFileSize ?? 0;
  } else {
    const parsedLength = parseNonNegativeSafeInt(rawContentLength);
    if (parsedLength === null) {
      return {
        ok: false,
        producerStatus: 400,
        consumerResponse: relayErrorResponse(
          502,
          "invalid_relay_headers",
          "Missing or invalid content length from computer.",
        ),
      };
    }
    contentLength = parsedLength;
  }

  const fileSize = parsedFileSize ?? contentLength;
  const mtimeMs = parsedMtime ?? session.expectedMtimeMs ?? 0;

  if (
    session.expectedSize !== undefined &&
    (parsedFileSize === null || parsedFileSize !== session.expectedSize)
  ) {
    return {
      ok: false,
      producerStatus: 409,
      consumerResponse: relayErrorResponse(
        409,
        "file_changed",
        "The file changed on the computer while streaming.",
      ),
    };
  }

  let contentRange: string | null = null;
  if (status === 200) {
    if (parsedFileSize !== null && parsedFileSize !== contentLength) {
      return {
        ok: false,
        producerStatus: 400,
        consumerResponse: relayErrorResponse(
          502,
          "invalid_relay_headers",
          "Content length does not match file size.",
        ),
      };
    }
  } else {
    const rawRange = headers.get(FILE_RELAY_HEADERS.contentRange)?.trim() ?? "";
    const match = CONTENT_RANGE_PATTERN.exec(rawRange);
    if (!match) {
      return {
        ok: false,
        producerStatus: 400,
        consumerResponse: relayErrorResponse(
          502,
          "invalid_relay_headers",
          "Missing or invalid content range from computer.",
        ),
      };
    }
    const start = parseNonNegativeSafeInt(match[1]!);
    const end = parseNonNegativeSafeInt(match[2]!);
    const total = parseNonNegativeSafeInt(match[3]!);
    if (
      start === null ||
      end === null ||
      total === null ||
      start > end ||
      end >= total ||
      end - start + 1 !== contentLength ||
      (parsedFileSize !== null && total !== parsedFileSize)
    ) {
      return {
        ok: false,
        producerStatus: 400,
        consumerResponse: relayErrorResponse(
          502,
          "invalid_relay_headers",
          "Inconsistent content range from computer.",
        ),
      };
    }

    const expected = session.expectedRange;
    if (expected) {
      if (expected.suffix !== undefined) {
        const expectedStart = Math.max(0, total - expected.suffix);
        if (start !== expectedStart || end !== total - 1) {
          return {
            ok: false,
            producerStatus: 400,
            consumerResponse: relayErrorResponse(
              502,
              "invalid_relay_headers",
              "Content range does not match requested suffix range.",
            ),
          };
        }
      } else if (expected.start !== undefined) {
        const expectedEnd =
          expected.end !== undefined ? Math.min(expected.end, total - 1) : total - 1;
        if (start !== expected.start || end !== expectedEnd) {
          return {
            ok: false,
            producerStatus: 400,
            consumerResponse: relayErrorResponse(
              502,
              "invalid_relay_headers",
              "Content range does not match requested range.",
            ),
          };
        }
      }
    }
    contentRange = `bytes ${start}-${end}/${total}`;
  }

  const contentType = headers.get("content-type")?.trim() || "application/octet-stream";
  const fileName = headers.get(FILE_RELAY_HEADERS.name);

  return {
    ok: true,
    headers: {
      status,
      contentLength,
      fileSize,
      mtimeMs,
      contentType,
      fileName,
      contentRange,
    },
  };
}

/**
 * Stateless per-transfer Durable Object pairing one browser GET/HEAD request
 * with one node HTTPS POST upload using `FixedLengthStream`.
 *
 * No transfer bytes or metadata are persisted in SQLite.
 */
export class FileRelayDO extends DurableObject<Env> {
  #session: RelaySession | null = null;
  #tokenConsumed = false;
  #pairingStarted = false;
  #settled = false;
  #cancelNotified = false;
  #finishNotified = false;
  #waitTimer: ReturnType<typeof setTimeout> | null = null;
  #handoffTimer: ReturnType<typeof setTimeout> | null = null;
  #abortController: AbortController | null = null;
  #pendingResponse: Response | null = null;
  #consumerDelivered = false;
  #consumerWaiter: ((response: Response) => void) | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  async register(input: RegisterFileRelayInput): Promise<void> {
    if (this.#session) {
      throw new Error("relay session already registered");
    }
    this.#session = {
      reqId: input.reqId,
      hubId: input.hubId,
      machineId: input.machineId,
      fileId: input.fileId,
      botId: input.botId,
      tokenDigest: await sha256Digest(input.token),
      method: input.method,
      ...(input.expectedRange ? { expectedRange: input.expectedRange } : {}),
      ...(input.expectedMtimeMs !== undefined ? { expectedMtimeMs: input.expectedMtimeMs } : {}),
      ...(input.expectedSize !== undefined ? { expectedSize: input.expectedSize } : {}),
    };
    const timeoutMs = input.timeoutMs ?? DEFAULT_RELAY_WAIT_TIMEOUT_MS;
    this.#waitTimer = setTimeout(() => {
      this.#waitTimer = null;
      if (this.#settled || this.#pairingStarted) return;
      this.#notifyCancel();
      this.#deliverConsumer(
        relayErrorResponse(
          504,
          "relay_timeout",
          "Timed out waiting for the computer to send this file.",
        ),
      );
      this.#settle();
    }, timeoutMs);
  }

  async handleFileError(payload: FileErrorPayload): Promise<{ ignored: boolean }> {
    // Node may emit `file_error` after POST already started or completed; ignore it cleanly.
    if (!this.#session || this.#settled || this.#pairingStarted) {
      return { ignored: true };
    }
    this.#clearWaitTimer();
    const response = mapFileErrorToResponse(payload.code, payload.size);
    this.#deliverConsumer(response);
    this.#settle();
    return { ignored: false };
  }

  async abort(): Promise<void> {
    if (this.#settled) return;
    this.#clearWaitTimer();
    this.#clearHandoffTimer();
    const hadSession = this.#session !== null;
    if (this.#abortController && !this.#abortController.signal.aborted) {
      this.#abortController.abort(new Error("consumer_aborted"));
    }
    this.#deliverConsumer(
      relayErrorResponse(499, "transfer_cancelled", "File transfer was cancelled."),
    );
    if (hadSession) {
      this.#notifyCancel();
    }
    this.#settle();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/upload") {
      return this.#handleUpload(request);
    }
    if (url.pathname === "/consume") {
      return this.#handleConsume(request);
    }
    return relayErrorResponse(404, "not_found", "Not found.");
  }

  async #handleConsume(request: Request): Promise<Response> {
    if (!this.#session) {
      return relayErrorResponse(404, "transfer_not_found", "File transfer not found.");
    }
    if (this.#consumerDelivered) {
      return relayErrorResponse(409, "transfer_already_consumed", "File transfer already started.");
    }
    if (request.signal.aborted) {
      await this.abort();
      return relayErrorResponse(499, "transfer_cancelled", "File transfer was cancelled.");
    }
    if (this.#pendingResponse) {
      this.#clearHandoffTimer();
      const response = this.#pendingResponse;
      this.#pendingResponse = null;
      this.#consumerDelivered = true;
      return response;
    }
    return new Promise<Response>((resolve) => {
      const onAbort = () => {
        if (this.#consumerWaiter === wrappedResolve) {
          this.#consumerWaiter = null;
        }
        void this.abort();
        resolve(relayErrorResponse(499, "transfer_cancelled", "File transfer was cancelled."));
      };
      const wrappedResolve = (response: Response) => {
        request.signal.removeEventListener("abort", onAbort);
        this.#consumerDelivered = true;
        resolve(response);
      };
      this.#consumerWaiter = wrappedResolve;
      request.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #handleUpload(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(405, "method_not_allowed", "Method not allowed.", {
        allow: "POST",
      });
    }
    const token = extractBearerToken(request.headers.get("authorization"));
    if (!token) {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(401, "unauthorized", "Missing bearer token.");
    }
    if (this.#tokenConsumed) {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(403, "forbidden", "Relay token has already been used.");
    }
    const session = this.#session;
    if (!session) {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(404, "transfer_not_found", "File transfer not found.");
    }

    // Validate token BEFORE consuming it so wrong guesses never burn a valid transfer.
    const match = await timingSafeTokenDigestEqual(session.tokenDigest, token);
    if (!match) {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(403, "forbidden", "Invalid relay token.");
    }
    if (this.#tokenConsumed || this.#settled) {
      await request.body?.cancel().catch(() => undefined);
      return relayErrorResponse(403, "forbidden", "Relay token has already been used.");
    }

    this.#tokenConsumed = true;
    this.#clearWaitTimer();

    const validation = validateProducerHeaders(request.headers, session);
    if (!validation.ok) {
      await request.body?.cancel().catch(() => undefined);
      this.#pairingStarted = true;
      this.#deliverConsumer(validation.consumerResponse);
      this.#notifyCancel();
      this.#settle();
      return relayErrorResponse(validation.producerStatus, "invalid_upload", "Upload rejected.");
    }

    this.#pairingStarted = true;
    const meta = validation.headers;
    const responseHeaders = new Headers();
    responseHeaders.set("cache-control", "no-store, no-transform");
    responseHeaders.set("content-type", meta.contentType);
    responseHeaders.set("content-length", String(meta.contentLength));
    responseHeaders.set("accept-ranges", "bytes");
    responseHeaders.set("etag", formatFileEtag(session.fileId, meta.mtimeMs, meta.fileSize));
    if (meta.mtimeMs > 0) {
      responseHeaders.set("last-modified", new Date(meta.mtimeMs).toUTCString());
    }
    if (meta.contentRange) {
      responseHeaders.set("content-range", meta.contentRange);
    }
    // Internal metadata headers read and stripped by the Worker before returning to browser.
    responseHeaders.set(FILE_RELAY_HEADERS.size, String(meta.fileSize));
    responseHeaders.set(FILE_RELAY_HEADERS.mtime, String(meta.mtimeMs));
    if (meta.fileName !== null) {
      responseHeaders.set(FILE_RELAY_HEADERS.name, meta.fileName);
    }

    if (session.method === "HEAD") {
      await request.body?.cancel().catch(() => undefined);
      this.#deliverConsumer(
        new Response(null, { status: meta.status, headers: responseHeaders }),
      );
      this.#settle();
      return new Response(null, {
        status: 200,
        headers: { "cache-control": "no-store, no-transform" },
      });
    }

    // Use FixedLengthStream so Content-Length / Accept-Ranges / 206 survive and truncation fails cleanly.
    const { readable, writable } = new FixedLengthStream(meta.contentLength);
    const abortController = new AbortController();
    this.#abortController = abortController;

    this.#deliverConsumer(
      new Response(readable, { status: meta.status, headers: responseHeaders }),
    );

    if (!this.#consumerDelivered && !this.#settled) {
      this.#handoffTimer = setTimeout(() => {
        this.#handoffTimer = null;
        if (this.#consumerDelivered || this.#settled) return;
        if (this.#abortController && !this.#abortController.signal.aborted) {
          this.#abortController.abort(new Error("consumer_handoff_timeout"));
        }
        this.#notifyCancel();
      }, DEFAULT_CONSUME_HANDOFF_TIMEOUT_MS);
    }

    // Hold the producer POST open until the FixedLengthStream transfer settles
    // (returning early breaks CF Workers).
    let producerReadError = false;
    try {
      if (request.body) {
        const reader = request.body.getReader();
        const writer = writable.getWriter();
        const onAbort = () => {
          void reader.cancel(abortController.signal.reason).catch(() => undefined);
          void writer.abort(abortController.signal.reason).catch(() => undefined);
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        // Watch writer.closed so a browser disconnecting mid-stream or while the
        // producer is stalled triggers immediate file_cancel to the node.
        void writer.closed.catch(() => {
          if (!producerReadError && !this.#settled && !abortController.signal.aborted) {
            this.#notifyCancel();
            abortController.abort(new Error("consumer_disconnected"));
          }
        });
        let bytesTransferred = 0;
        try {
          while (true) {
            if (abortController.signal.aborted) {
              throw abortController.signal.reason ?? new Error("consumer_aborted");
            }
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
              chunk = await reader.read();
            } catch (readErr) {
              producerReadError = true;
              throw readErr;
            }
            if (chunk.done) break;
            const { value } = chunk;
            if (value && value.byteLength > 0) {
              bytesTransferred += value.byteLength;
              if (bytesTransferred > meta.contentLength) {
                producerReadError = true;
                throw new Error("upload_exceeds_content_length");
              }
              await writer.write(value);
            }
          }
          if (bytesTransferred !== meta.contentLength) {
            producerReadError = true;
            throw new Error("upload_truncated");
          }
          await writer.close();
        } finally {
          abortController.signal.removeEventListener("abort", onAbort);
          reader.releaseLock();
          writer.releaseLock();
        }
      } else if (meta.contentLength === 0) {
        const writer = writable.getWriter();
        await writer.close();
      } else {
        producerReadError = true;
        throw new Error("missing_request_body");
      }
      return new Response(null, {
        status: 200,
        headers: { "cache-control": "no-store, no-transform" },
      });
    } catch (error) {
      await writable.abort(error).catch(() => undefined);
      if (!producerReadError && !abortController.signal.aborted) {
        this.#notifyCancel();
      }
      if (abortController.signal.aborted) {
        return new Response(null, {
          status: 499,
          headers: { "cache-control": "no-store, no-transform" },
        });
      }
      return new Response("stream_failed", {
        status: 502,
        headers: { "cache-control": "no-store, no-transform" },
      });
    } finally {
      this.#settle();
    }
  }

  #deliverConsumer(response: Response): void {
    if (this.#consumerDelivered) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    const waiter = this.#consumerWaiter;
    if (waiter) {
      this.#consumerWaiter = null;
      waiter(response);
      return;
    }
    if (this.#pendingResponse) {
      void this.#pendingResponse.body?.cancel().catch(() => undefined);
    }
    this.#pendingResponse = response;
  }

  #notifyCancel(): void {
    if (this.#cancelNotified || !this.#session) return;
    this.#cancelNotified = true;
    const { hubId, reqId } = this.#session;
    const hub = this.env.HUB.get(this.env.HUB.idFromName(hubId)) as unknown as HubCancelRpc;
    this.ctx.waitUntil(hub.cancelFileFetch(reqId).catch(() => undefined));
  }

  #notifyFinish(): void {
    if (this.#cancelNotified || this.#finishNotified || !this.#session) return;
    this.#finishNotified = true;
    const { hubId, reqId } = this.#session;
    const hub = this.env.HUB.get(this.env.HUB.idFromName(hubId)) as unknown as HubCancelRpc;
    this.ctx.waitUntil(hub.finishFileFetch(reqId).catch(() => undefined));
  }

  #clearWaitTimer(): void {
    if (this.#waitTimer !== null) {
      clearTimeout(this.#waitTimer);
      this.#waitTimer = null;
    }
  }

  #clearHandoffTimer(): void {
    if (this.#handoffTimer !== null) {
      clearTimeout(this.#handoffTimer);
      this.#handoffTimer = null;
    }
  }

  #settle(): void {
    this.#settled = true;
    this.#clearWaitTimer();
    this.#clearHandoffTimer();
    this.#abortController = null;
    this.#notifyFinish();
    if (this.#consumerDelivered) {
      this.#session = null;
      this.#pendingResponse = null;
    }
  }
}
