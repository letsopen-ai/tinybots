#!/usr/bin/env node
// Captures issue #359 clipboard-image paste states from the built web app
// (packages/web/dist) against a tiny local mock API. No network access.
// Sequence: dispatches a synthetic image-only ClipboardEvent (with a PNG File
// in DataTransfer) on the focused composer textarea, waits for the mock upload
// to finish ("Ready"), and on desktop fills the draft text separately before
// screenshotting and clicking Send.
// Screenshots demonstrate layout and attachment flow against a local mock API
// only; native mobile clipboard behavior and mixed text insertion remain unverified.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, sleep } from "./rehearsal/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "packages", "web", "dist");
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-359");
const DESKTOP_SAMPLE = path.join(ROOT, "docs", "screenshots", "issue-379", "default-origin-chat-desktop.png");
const MOBILE_SAMPLE = path.join(ROOT, "docs", "screenshots", "issue-379", "default-origin-chat-mobile.png");
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-359] ${msg}`);

async function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function clickableHelpers(page) {
  const visible = `(el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }`;
  return {
    async clickButtonByText(text, { exact = true, within = null } = {}) {
      const ok = await page.evaluate(`(() => {
        const visible = ${visible};
        const root = ${within ? `document.querySelector(${JSON.stringify(within)})` : "document"};
        if (!root) return false;
        const els = Array.from(root.querySelectorAll('button, [role="button"]'));
        const t = ${JSON.stringify(text)};
        const el = els.find((e) => visible(e) && (${exact ? `(e.innerText || '').trim() === t || (e.textContent || '').trim() === t` : `(e.innerText || e.textContent || '').includes(t)`}));
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`);
      if (!ok) throw new Error(`button not found: ${text}`);
      await sleep(250);
    },
    async clickAria(label) {
      const ok = await page.evaluate(`(() => {
        const visible = ${visible};
        const el = Array.from(document.querySelectorAll('[aria-label]')).find((e) => visible(e) && e.getAttribute('aria-label') === ${JSON.stringify(label)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`);
      if (!ok) throw new Error(`aria element not found: ${label}`);
      await sleep(300);
    },
    async fill(aria, value) {
      const ok = await page.evaluate(`(() => {
        const el = document.querySelector('[aria-label=' + JSON.stringify(${JSON.stringify(aria)}) + ']');
        if (!el) return false;
        el.focus();
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        return true;
      })()`);
      if (!ok) throw new Error(`field not found: ${aria}`);
      await sleep(150);
    },
  };
}

async function pasteImage(page, filePath, name) {
  const base64 = fs.readFileSync(filePath).toString("base64");
  const result = await page.evaluate(`(() => {
    const binary = atob(${JSON.stringify(base64)});
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(name)}, { type: "image/png", lastModified: Date.now() });
    const data = new DataTransfer();
    data.items.add(file);
    const input = document.querySelector('[aria-label="Message"]');
    if (!input) return { ok: false, reason: "message textarea missing" };
    input.focus();
    const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
    const notCancelled = input.dispatchEvent(event);
    return {
      ok: true,
      notCancelled,
      itemKinds: Array.from(data.items).map((item) => ({ kind: item.kind, type: item.type })),
      fileCount: data.files ? data.files.length : 0,
    };
  })()`);
  assert(result.ok, `paste failed: ${JSON.stringify(result)}`);
  assert(result.notCancelled, `paste event was cancelled: ${JSON.stringify(result)}`);
  log(`pasted ${name} (${result.fileCount} files, items=${JSON.stringify(result.itemKinds)})`);
}

async function waitPendingReady(page, name) {
  await page.waitFor(
    `(() => {
      const tray = document.querySelector('.composerAttachments');
      if (!tray || !tray.innerText.includes(${JSON.stringify(name)}) || !tray.innerText.includes('Ready')) return false;
      const img = tray.querySelector('img');
      return !!img && img.complete && img.naturalWidth > 0;
    })()`,
    { label: `pending attachment ${name} ready with preview`, timeout: 12000 },
  );
  await sleep(300);
}

async function main() {
  assert(fs.existsSync(path.join(DIST_DIR, "index.html")), "Run pnpm --filter @tinybots/web build first");
  assert(fs.existsSync(DESKTOP_SAMPLE), `Missing sample image ${DESKTOP_SAMPLE}`);
  assert(fs.existsSync(MOBILE_SAMPLE), `Missing sample image ${MOBILE_SAMPLE}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-issue359-"));
  const cleanup = [];

  try {
    const now = Date.now();
    const botId = "bot_issue359";
    const session = {
      id: "ses_trip",
      botId,
      title: "Tokyo trip planning",
      kind: "chat",
      archivedAt: null,
      lastOpenedAt: now - 5_000,
      createdAt: now - 864_000_000,
      updatedAt: now - 5_000,
    };
    const bot = {
      id: botId,
      name: "Sunny",
      themeColor: "apricot",
      avatar: { glyph: "sun" },
      role: "Travel planner",
      personality: "Calm and organised",
      soul: "## Purpose\nKeep trips calm, clear and well planned.",
      modelConnectionId: "ai_gateway",
      modelId: "default",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: now - 86_400_000 * 20,
      updatedAt: now - 10_000,
      activeRuns: [],
      activeRun: null,
    };
    const messages = [
      {
        id: "m_ask",
        sessionId: session.id,
        role: "user",
        text: "Can you check my Tokyo hotel booking?",
        createdAt: now - 600_000,
      },
      {
        id: "m_reply",
        sessionId: session.id,
        role: "assistant",
        text: "Sure — paste or attach the confirmation screenshot and I'll check the dates and cancellation window.",
        createdAt: now - 590_000,
      },
    ];
    const uploadedAttachments = new Map();
    let nextAttachment = 1;
    let nextMessage = 1;
    let nextRun = 1;

    const mimeMap = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".webp": "image/webp",
      ".json": "application/json",
    };

    const server = http.createServer(async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      const p = url.pathname;
      const json = (data, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };

      if (p === "/api/bots") return json({ bots: [bot] });
      if (p === `/api/bots/${botId}`) return json({ bot });
      if (p === `/api/bots/${botId}/sessions`) return json({ sessions: [session] });
      const historyMatch = p.match(new RegExp(`^/api/bots/${botId}/sessions/${session.id}/messages$`));
      if (historyMatch && request.method === "GET") {
        return json({
          session,
          messages,
          activeRun: null,
          lastSeq: 10,
          snapshotSeq: 10,
          memoryReceipts: [],
          soulReceipts: [],
          memoryBatches: [],
          memoryUses: [],
          approvals: [],
          secretRequests: [],
          queuedMessages: [],
        });
      }
      if (historyMatch && request.method === "POST") {
        const body = await readJson(request);
        const attachments = (body.attachmentIds ?? [])
          .map((id) => uploadedAttachments.get(id)?.attachment)
          .filter(Boolean);
        const createdAt = Date.now();
        const runId = `run_${nextRun++}`;
        const message = {
          id: `m_user_${nextMessage++}`,
          sessionId: session.id,
          role: "user",
          text: typeof body.text === "string" ? body.text : "",
          ...(attachments.length > 0 ? { attachments } : {}),
          runId,
          createdAt,
        };
        messages.push(message);
        const run = {
          id: runId,
          botId,
          origin: "chat",
          sessionId: session.id,
          sessionTitle: session.title,
          sourceSessionId: session.id,
          sourceSessionTitle: session.title,
          status: "running",
          startedAt: createdAt,
          updatedAt: createdAt,
        };
        log(`sendMessage ${JSON.stringify({ text: message.text, attachmentIds: body.attachmentIds ?? [] })}`);
        return json({ accepted: true, message, run });
      }
      const uploadMatch = p.match(new RegExp(`^/api/bots/${botId}/attachments$`));
      if (uploadMatch && request.method === "POST") {
        const body = await readJson(request);
        const bytes = Buffer.from(String(body.data ?? "").replace(/^data:[^,]*,/, ""), "base64");
        const id = `att_${nextAttachment++}`;
        const attachment = {
          id,
          name: body.name || "attachment",
          mimeType: body.mimeType || "application/octet-stream",
          size: bytes.length,
          kind: body.kind || "file",
          ...(String(body.mimeType).startsWith("image/") && bytes.length >= 24
            ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
            : {}),
          createdAt: Date.now(),
        };
        uploadedAttachments.set(id, { attachment, bytes });
        log(`uploadAttachment ${JSON.stringify({ id, name: attachment.name, kind: attachment.kind, size: attachment.size })}`);
        return json({ attachment });
      }
      const attachmentMatch = p.match(new RegExp(`^/api/bots/${botId}/attachments/([^/]+)$`));
      if (attachmentMatch && request.method === "GET") {
        const found = uploadedAttachments.get(decodeURIComponent(attachmentMatch[1]));
        if (!found) return json({ error: "not_found" }, 404);
        response.writeHead(200, {
          "content-type": found.attachment.mimeType,
          "cache-control": "no-store",
        });
        response.end(found.bytes);
        return;
      }
      if (p === "/api/machines") return json({ machines: [] });
      if (p === "/api/auth/passkeys") {
        return json({ passkeys: [], step: null, device: null, notices: [], passkeyRequired: false });
      }
      if (p === "/api/model/connections") {
        return json({ connections: [], aiGateway: { available: true, defaultGatewayId: "default" } });
      }
      if (p === "/api/events" || p.endsWith("/events")) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        response.write(": ok\n\n");
        return;
      }
      if (p.startsWith("/api/")) {
        if (p.includes("/approvals")) return json({ approvals: [] });
        if (p.includes("/agent-activity")) return json({ activity: [] });
        if (p.includes("/works")) return json({ works: [], nextCursor: null });
        if (p.includes("/inbox")) return json({ items: [], nextCursor: null });
        if (p.includes("/memories")) return json({ memories: [] });
        if (p.includes("/push")) return json({ supported: false, enabled: false });
        if (p.includes("/usage")) return json({ usage: null, notices: [] });
        if (p.includes("/step-rules")) return json({ rules: [] });
        return json({ ok: true });
      }

      const rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
      const filePath = path.join(DIST_DIR, path.normalize(rel));
      if (filePath.startsWith(DIST_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        response.writeHead(200, {
          "content-type": mimeMap[path.extname(filePath)] ?? "application/octet-stream",
        });
        response.end(fs.readFileSync(filePath));
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(fs.readFileSync(path.join(DIST_DIR, "index.html")));
    });

    const port = await listen(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanup.push(() => {
      server.closeAllConnections();
      server.close();
    });

    const chrome = await launchChrome({
      port: await freePort(),
      userDataDir: path.join(tempDir, "chrome"),
      width: 1440,
      height: 1000,
      disableProxy: true,
    });
    cleanup.unshift(() => chrome.close());

    const openPage = async ({ width, height, mobile }) => {
      const page = await chrome.newPage({ width, height, mobile, newWindow: true });
      await page.send(
        "Emulation.setEmulatedMedia",
        { features: [{ name: "prefers-color-scheme", value: "light" }] },
        page.sessionId,
      );
      await page.goto(baseUrl);
      await page.waitFor(
        `document.body.innerText.includes("Tokyo trip planning") && !!document.querySelector('[aria-label="Message"]')`,
        { label: "app loaded", timeout: 12000 },
      );
      await page.waitFor("document.fonts.status === 'loaded'", { label: "fonts" });
      await sleep(450);
      return page;
    };
    const snap = async (page, name) => {
      const file = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot(file);
      log(`captured ${path.relative(ROOT, file)}`);
    };

    // Desktop: dispatch a synthetic image-only ClipboardEvent on the focused
    // composer, wait for the mock upload to reach "Ready", then fill the draft
    // text separately before screenshotting the pending state.
    const desktop = await openPage({ width: 1440, height: 1000, mobile: false });
    const h = clickableHelpers(desktop);
    await pasteImage(desktop, DESKTOP_SAMPLE, "tokyo-confirmation.png");
    await waitPendingReady(desktop, "tokyo-confirmation.png");
    await h.fill("Message", "Here's the confirmation — can you check the dates?");
    await waitPendingReady(desktop, "tokyo-confirmation.png");
    const pendingState = await desktop.evaluate(`(() => {
      const tray = document.querySelector('.composerAttachments');
      const input = document.querySelector('[aria-label="Message"]');
      return {
        trayText: tray?.innerText ?? "",
        preview: (() => { const img = tray?.querySelector('img'); return !!img && img.complete && img.naturalWidth > 0 && img.getAttribute('src')?.startsWith('blob:'); })(),
        draft: input?.value ?? "",
      };
    })()`);
    assert(
      pendingState.preview && pendingState.trayText.includes("Ready") && pendingState.trayText.includes("tokyo-confirmation.png"),
      `pending pasted image preview missing: ${JSON.stringify(pendingState)}`,
    );
    assert(pendingState.draft.includes("check the dates"), `composer text missing: ${JSON.stringify(pendingState)}`);
    await snap(desktop, "pending-pasted-image-desktop");

    // Mobile (390x844): dispatch the same synthetic image-only ClipboardEvent
    // and wait for "Ready" (verifies mobile layout only, not native mobile clipboard).
    const mobile = await openPage({ width: 390, height: 844, mobile: true });
    await pasteImage(mobile, MOBILE_SAMPLE, "tokyo-confirmation.png");
    await waitPendingReady(mobile, "tokyo-confirmation.png");
    const mobileState = await mobile.evaluate(`(() => {
      const tray = document.querySelector('.composerAttachments');
      const img = tray?.querySelector('img');
      return {
        trayText: tray?.innerText ?? "",
        preview: !!img && img.complete && img.naturalWidth > 0,
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      };
    })()`);
    assert(
      mobileState.preview && mobileState.trayText.includes("Ready") && !mobileState.overflowX,
      `mobile pending pasted image wrong: ${JSON.stringify(mobileState)}`,
    );
    await snap(mobile, "pending-pasted-image-mobile");
    await mobile.send("Page.close", {}, mobile.sessionId).catch(() => undefined);

    // Click Send from desktop (upload already finished before Send) and wait
    // for the persisted image bubble to render.
    await h.clickAria("Send message");
    await desktop.waitFor(
      `(() => {
        const button = document.querySelector('[aria-label="Open image: tokyo-confirmation.png"]');
        const img = button?.querySelector('img');
        return !!img && img.complete && img.naturalWidth > 0 && !document.querySelector('.composerAttachments');
      })()`,
      { label: "sent image attachment rendered", timeout: 12000 },
    );
    await desktop.waitFor(
      `document.body.innerText.includes("Here's the confirmation")`,
      { label: "sent text rendered" },
    );
    await sleep(500);
    const sentState = await desktop.evaluate(`(() => {
      const button = document.querySelector('[aria-label="Open image: tokyo-confirmation.png"]');
      const img = button?.querySelector('img');
      return {
        hasImageButton: !!button,
        imageLoaded: !!img && img.complete && img.naturalWidth > 0,
        hasText: document.body.innerText.includes("Here's the confirmation — can you check the dates?"),
        pendingGone: !document.querySelector('.composerAttachments'),
      };
    })()`);
    assert(
      sentState.hasImageButton && sentState.imageLoaded && sentState.hasText && sentState.pendingGone,
      `sent attachment state wrong: ${JSON.stringify(sentState)}`,
    );
    await snap(desktop, "sent-image-desktop");
    await desktop.send("Page.close", {}, desktop.sessionId).catch(() => undefined);
  } finally {
    for (const step of cleanup) {
      try {
        await step();
      } catch {
        // Keep cleaning up.
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`[issue-359] FAILED: ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
