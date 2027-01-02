import { FRAME_TYPES } from "@tinybots/protocol";
import { handleApi } from "./api";
import { authenticateRequest } from "./auth/session";
import { handleAuthRequest } from "./auth/routes";
import { BotDO } from "./bot-do";
import type { Env } from "./env";
import { FileRelayDO } from "./file-relay-do";
import { handleRelayUploadPublic } from "./file-relay";
import { HubDO } from "./hub-do";
import {
  checkHostAndOrigin,
  jsonError,
  withSecurityHeaders,
} from "./http/security";
import { isArtifactFramePath } from "./http/artifact-frame";
import { renderPasskeyResetPage, renderSetupPage } from "./http/setup-page";
import { handleMachineApi, handleMachinePublic } from "./machines";
import { handleOAuthPublic } from "./connectors/oauth";

export { BotDO, FileRelayDO, HubDO };
export type { Env };

export function createHealthResponse(): Response {
  return Response.json({
    ok: true,
    // Matches the live Worker name; see cloudflare.config.ts for why it is not renamed here.
    service: "tinybots-cloud",
    protocolFrames: FRAME_TYPES.length,
    // `deploy --reset-passkeys` checks this before it stores a code.
    passkeyReset: true,
  });
}

function isSetupPagePath(pathname: string): boolean {
  return (
    pathname === "/setup" ||
    pathname === "/setup/" ||
    pathname === "/invite" ||
    pathname === "/invite/" ||
    isPasskeyResetPath(pathname)
  );
}

function isPasskeyResetPath(pathname: string): boolean {
  return pathname === "/reset-passkeys" || pathname === "/reset-passkeys/";
}

const FILE_RELAY_PATH = /^\/api\/bots\/[^/]+\/files\/[^/]+$/;

function isFileRelayPath(pathname: string): boolean {
  return FILE_RELAY_PATH.test(pathname);
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function isAuthPath(pathname: string): boolean {
  return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

const SQL_PROBE_SEGMENT = /\.sql(?:ite\d?)?(?:$|\.)/;
const LEGACY_SERVER_SCRIPT_SEGMENT = /\.(?:asp|aspx|jsp|jspx|cgi)(?:$|\.)/;
const MULTI_ENCODED_DOT_PREFIX = /^%(?:25)*2e/;
const MAX_PATHNAME_DECODE_PASSES = 5;

function decodeRepeatedly(value: string): string {
  let current = value;
  for (let i = 0; i < MAX_PATHNAME_DECODE_PASSES; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function decodePathname(pathname: string): string {
  const decoded = decodeRepeatedly(pathname);
  // If an unrelated malformed percent sequence (e.g. `/%E0%A4%A/%252eenv`)
  // aborted whole-path decoding, still decode valid individual segments.
  if (decoded === pathname && pathname.includes("%")) {
    return pathname
      .split("/")
      .map((segment) => decodeRepeatedly(segment))
      .join("/");
  }
  return decoded;
}

/**
 * Identifies obvious vulnerability-scanner probe paths so `serveWebAsset`
 * returns a direct 404 instead of falling back to `/index.html`.
 */
export function isScannerProbePath(pathname: string): boolean {
  const normalized = decodePathname(pathname).toLowerCase();
  if (normalized === "/xmlrpc.php") {
    return true;
  }
  if (normalized.includes(".php") || normalized.includes(".phtml")) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    // Hidden dotfiles/dot-directories at any depth (e.g. /.env, /.git/config,
    // /.aws/credentials), including deeply multi-encoded leading `%2e` segments
    // that still remain after the bounded decode passes, except the RFC 8615
    // root /.well-known/ namespace.
    if (
      (segment.startsWith(".") || MULTI_ENCODED_DOT_PREFIX.test(segment)) &&
      !(i === 0 && segment === ".well-known")
    ) {
      return true;
    }
    // WordPress, backup, and CGI scanner paths.
    if (
      segment.startsWith("wp-") ||
      segment.startsWith("backup") ||
      segment === "cgi-bin"
    ) {
      return true;
    }
    // SQL dumps/databases and legacy server-side script probes.
    if (
      SQL_PROBE_SEGMENT.test(segment) ||
      LEGACY_SERVER_SCRIPT_SEGMENT.test(segment)
    ) {
      return true;
    }
  }
  return false;
}

async function serveWebAsset(request: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) {
    return new Response("Not Found", { status: 404 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }
  // Check before env.ASSETS.fetch(): with `notFoundHandling: "single-page-application"`
  // configured on ASSETS, Cloudflare's asset worker itself returns 200 /index.html
  // for missing paths rather than 404.
  const url = new URL(request.url);
  if (isScannerProbePath(url.pathname)) {
    return new Response(request.method === "HEAD" ? null : "Not Found", {
      status: 404,
    });
  }
  const assetResponse = await env.ASSETS.fetch(request);
  if (assetResponse.status !== 404) {
    return assetResponse;
  }
  const indexUrl = new URL(url);
  indexUrl.pathname = "/index.html";
  indexUrl.search = "";
  const fallback = await env.ASSETS.fetch(
    new Request(indexUrl.toString(), {
      method: request.method,
      headers: request.headers,
    }),
  );
  return fallback.status === 404 ? assetResponse : fallback;
}

const worker: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const guard = checkHostAndOrigin(request, env);
    if (guard) {
      return withSecurityHeaders(guard);
    }

    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      if (request.method !== "GET") {
        return withSecurityHeaders(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { allow: "GET" },
          }),
        );
      }
      return withSecurityHeaders(createHealthResponse());
    }

    if (isSetupPagePath(url.pathname)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return withSecurityHeaders(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { allow: "GET, HEAD" },
          }),
        );
      }
      const page = isPasskeyResetPath(url.pathname)
        ? renderPasskeyResetPage()
        : renderSetupPage();
      return withSecurityHeaders(
        new Response(request.method === "HEAD" ? null : page.html, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        }),
        { scriptNonce: page.nonce },
      );
    }

    const publicOAuthResponse = await handleOAuthPublic(request, env);
    if (publicOAuthResponse) {
      return withSecurityHeaders(publicOAuthResponse);
    }

    const publicMachineResponse = await handleMachinePublic(request, env);
    if (publicMachineResponse) {
      return withSecurityHeaders(publicMachineResponse);
    }

    const relayUploadResponse = await handleRelayUploadPublic(request, env);
    if (relayUploadResponse) {
      return relayUploadResponse;
    }

    if (isApiPath(url.pathname)) {
      if (isAuthPath(url.pathname)) {
        return withSecurityHeaders(await handleAuthRequest(request, env, url));
      }
      const authenticated = await authenticateRequest(request, env);
      if (!authenticated) {
        if (url.pathname === "/api/export" && request.method === "GET") {
          return withSecurityHeaders(
            new Response(
              "Sign in to tinybots to download your data export. Open the app, sign in again, then press Download export.\n",
              {
                status: 401,
                headers: {
                  "content-type": "text/plain; charset=utf-8",
                  "cache-control": "no-store",
                },
              },
            ),
          );
        }
        return withSecurityHeaders(jsonError(401, "unauthorized"));
      }
      const machineApiResponse = await handleMachineApi(request, env, ctx, {
        deviceId: authenticated.device.id,
      });
      if (machineApiResponse) {
        return withSecurityHeaders(machineApiResponse);
      }
      const response = await handleApi(request, env, ctx, {
        deviceId: authenticated.device.id,
      });
      const isPdfInline =
        response.ok &&
        isFileRelayPath(url.pathname) &&
        url.searchParams.get("download") !== "1" &&
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
          "application/pdf" &&
        (response.headers.get("content-disposition")?.toLowerCase().startsWith("inline") ?? false);
      return withSecurityHeaders(response, {
        artifactFrame: response.ok && isArtifactFramePath(url.pathname),
        allowSameOriginFrame: isPdfInline,
      });
    }

    return withSecurityHeaders(await serveWebAsset(request, env));
  },
};

export default worker;
