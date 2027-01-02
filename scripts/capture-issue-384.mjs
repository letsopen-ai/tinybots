#!/usr/bin/env node
// Captures issue #384 memory receipt placement from the built web app
// (packages/web/dist) against a tiny local mock API. No network access.
//
// CAPTURE_MODE=before|after (default after)
// TINYBOTS_WEB_DIST=/path/to/dist  (optional; defaults to this repo's web build)

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, sleep } from "./rehearsal/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = process.env.TINYBOTS_WEB_DIST
  ? path.resolve(process.env.TINYBOTS_WEB_DIST)
  : path.join(ROOT, "packages", "web", "dist");
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-384");
const MODE = process.env.CAPTURE_MODE === "before" ? "before" : "after";
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-384:${MODE}] ${msg}`);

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

const OLD_TEXT =
  "GitHub issue 和 PR 相关操作（认领/assign、评论、创建/更新/关闭 issue、推送 fix 分支、创建/更新 PR、请求 review）都不需要先征求 owner 同意";
const NEW_TEXT = "Always confirm before closing an issue.";

async function main() {
  assert(fs.existsSync(path.join(DIST_DIR, "index.html")), "Run pnpm --filter @tinybots/web build first");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-issue384-"));
  const cleanup = [];

  try {
    const now = Date.now();
    const botId = "bot_issue384";
    const sessionId = "ses_long_chat";
    const session = {
      id: sessionId,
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

    const base = now - 3_600_000;
    const turns = 30;
    const messages = [];
    for (let i = 0; i < turns; i += 1) {
      const isOld = i === 0;
      const isRecent = i === turns - 1;
      const userId = isOld ? "u_old" : isRecent ? "u_recent" : `u_${i}`;
      const replyId = isOld ? "a_old" : isRecent ? "a_recent" : `a_${i}`;
      const runId = isOld ? "run_old" : isRecent ? "run_recent" : `run_${i}`;
      const at = base + i * 20_000;
      messages.push({
        id: userId,
        sessionId,
        role: "user",
        runId,
        text: isOld
          ? "Remember our GitHub issue and PR conventions for my bots."
          : isRecent
            ? "Actually, always confirm before closing an issue."
            : `Planning note ${i}: compare a few options for the trip.`,
        createdAt: at,
      });
      messages.push({
        id: replyId,
        sessionId,
        role: "assistant",
        runId,
        text: isOld
          ? "Noted. I will follow those conventions for GitHub issue and PR work."
          : isRecent
            ? "Understood. I will confirm with you before closing an issue from now on."
            : `Here is a short update for note ${i}.`,
        createdAt: at + 5_000,
      });
    }
    const oldMemory = {
      id: "mem_old",
      botId,
      scope: "bot",
      kind: "convention",
      text: OLD_TEXT,
      sourceSessionId: sessionId,
      createdAt: base + 2_000,
      updatedAt: base + 2_000,
    };
    const newMemory = {
      id: "mem_new",
      botId,
      scope: "bot",
      kind: "convention",
      text: NEW_TEXT,
      sourceSessionId: sessionId,
      createdAt: base + (turns - 1) * 20_000 + 2_000,
      updatedAt: base + (turns - 1) * 20_000 + 2_000,
    };
    const receipts = [
      {
        sessionId,
        runId: "run_old",
        messageId: "u_old",
        action: "saved",
        memory: oldMemory,
        at: base + 2_000,
      },
      {
        sessionId,
        runId: "run_recent",
        messageId: "u_recent",
        action: "replaced",
        memory: newMemory,
        replaced: oldMemory,
        at: base + (turns - 1) * 20_000 + 2_000,
      },
    ];

    const encodeCursor = (index) => Buffer.from(`idx:${index}`).toString("base64url");
    const decodeCursor = (value) => {
      try {
        const raw = Buffer.from(value, "base64url").toString("utf8");
        const match = raw.match(/^idx:(\d+)$/);
        return match ? Number(match[1]) : null;
      } catch {
        return null;
      }
    };
    const pageOf = (limitRaw, beforeRaw) => {
      const limit = Math.max(1, Math.min(100, Number(limitRaw) || 50));
      const before = beforeRaw ? decodeCursor(beforeRaw) : null;
      const end = before === null ? messages.length : Math.min(before, messages.length);
      const start = Math.max(0, end - limit);
      const slice = messages.slice(start, end);
      return {
        session,
        messages: slice,
        activeRun: null,
        lastSeq: 4,
        snapshotSeq: 4,
        hasOlder: start > 0,
        hasNewer: end < messages.length,
        oldestCursor: slice.length ? encodeCursor(start) : null,
        newestCursor: slice.length ? encodeCursor(end) : null,
        coverage: before !== null || end < messages.length ? "older" : "latest",
        memoryReceipts: receipts,
        soulReceipts: [],
        memoryBatches: [],
        memoryUses: [],
        approvals: [],
        secretRequests: [],
        queuedMessages: [],
      };
    };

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

    const server = http.createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      const p = url.pathname;
      const json = (data, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      if (p === "/api/bots") return json({ bots: [bot] });
      if (p === `/api/bots/${botId}`) return json({ bot });
      if (p === `/api/bots/${botId}/sessions`) return json({ sessions: [session] });
      const msgMatch = p.match(new RegExp(`^/api/bots/${botId}/sessions/([^/]+)/messages$`));
      if (msgMatch) {
        return json(pageOf(url.searchParams.get("limit"), url.searchParams.get("before")));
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
        if (p.includes("/memories")) return json({ memories: [newMemory] });
        if (p.includes("/routines")) return json({ routines: [] });
        if (p.includes("/approvals")) return json({ approvals: [] });
        if (p.includes("/agent-activity")) return json({ activity: [] });
        if (p.includes("/works")) return json({ works: [], nextCursor: null });
        if (p.includes("/inbox")) return json({ items: [], nextCursor: null });
        if (p.includes("/learned")) return json({ items: [], nextCursor: null });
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

    const inspect = async (page) =>
      page.evaluate(`(() => {
        const strips = Array.from(document.querySelectorAll(".saved")).map((el) => {
          const entry = el.closest(".entry");
          return { text: el.innerText, entryId: entry?.id || "", entryClass: entry?.className || "" };
        });
        const text = document.body.innerText;
        const loadEarlier = Array.from(document.querySelectorAll("button")).some((b) =>
          (b.innerText || "").includes("Load earlier messages"),
        );
        return { strips, hasOld: text.includes(${JSON.stringify(OLD_TEXT)}), hasNew: text.includes(${JSON.stringify(NEW_TEXT)}), loadEarlier };
      })()`);

    const waitForChat = (page, label) =>
      page.waitFor(
        `document.body.innerText.includes("Tokyo trip planning") && document.body.innerText.includes(${JSON.stringify(MODE === "before" ? OLD_TEXT.slice(0, 22) : NEW_TEXT)})`,
        { label, timeout: 15000 },
      );

    const desktop = await chrome.newPage({ width: 1440, height: 1000, mobile: false, newWindow: true });
    await desktop.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, desktop.sessionId);
    await desktop.goto(baseUrl);
    await waitForChat(desktop, "desktop chat loaded");
    await desktop.waitFor("document.fonts.status === 'loaded'", { label: "desktop fonts" });
    await sleep(700);

    const beforeState = await inspect(desktop);
    log(`desktop state ${JSON.stringify(beforeState)}`);
    const oldStrip = beforeState.strips.find((strip) => strip.text.includes(OLD_TEXT.slice(0, 16)));
    const newStrip = beforeState.strips.find((strip) => strip.text.includes(NEW_TEXT));
    if (MODE === "before") {
      assert(oldStrip, "before: expected the stale Remembered receipt in the DOM");
      assert(!oldStrip.entryId && oldStrip.entryClass.includes("receiptEntry"), `before: expected the old receipt pinned as a footer, got ${JSON.stringify(oldStrip)}`);
    } else {
      assert(newStrip && newStrip.entryId === "thread-message-u_recent", `after: replacement receipt should be anchored to u_recent, got ${JSON.stringify(newStrip)}`);
      assert(!beforeState.hasOld, "after: old stale Remembered snapshot must not be pinned on the newest window");
    }

    const snap = async (page, name) => {
      const file = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot(file);
      log(`captured ${path.relative(ROOT, file)}`);
    };

    if (MODE === "before") {
      await snap(desktop, "before-desktop-recent");
    } else {
      await snap(desktop, "after-desktop-recent");
      // Load the older page: the original receipt belongs under u_old, not at the bottom.
      const clicked = await desktop.evaluate(`(() => {
        const button = Array.from(document.querySelectorAll("button")).find((b) => (b.innerText || "").includes("Load earlier messages"));
        if (!button) return false;
        button.click();
        return true;
      })()`);
      assert(clicked, "after: Load earlier messages button not found");
      await desktop.waitFor(
        `(() => { const el = Array.from(document.querySelectorAll("#thread-message-u_old .saved")).find((s) => s.innerText.includes(${JSON.stringify(OLD_TEXT.slice(0, 16))})); return !!el; })()`,
        { label: "old receipt anchored under u_old", timeout: 8000 },
      );
      await sleep(400);
      await desktop.evaluate(`(() => { const el = document.getElementById("thread-message-u_old"); if (el) el.scrollIntoView({ block: "start" }); })()`);
      await sleep(300);
      const loadedState = await inspect(desktop);
      log(`desktop after older page ${JSON.stringify(loadedState)}`);
      assert(
        loadedState.strips.every((strip) => !strip.entryClass.includes("receiptEntry") || strip.entryId),
        `after: no receipt may be pinned as a footer, got ${JSON.stringify(loadedState.strips)}`,
      );
      await snap(desktop, "after-desktop-old-receipt-in-place");
    }
    await desktop.send("Page.close", {}, desktop.sessionId).catch(() => undefined);

    const mobile = await chrome.newPage({ width: 390, height: 844, mobile: true, newWindow: true });
    await mobile.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, mobile.sessionId);
    await mobile.goto(baseUrl);
    await waitForChat(mobile, "mobile chat loaded");
    await mobile.waitFor("document.fonts.status === 'loaded'", { label: "mobile fonts" });
    await sleep(700);
    const mobileState = await inspect(mobile);
    log(`mobile state ${JSON.stringify(mobileState)}`);
    if (MODE === "before") {
      const oldMobile = mobileState.strips.find((strip) => strip.text.includes(OLD_TEXT.slice(0, 16)));
      assert(oldMobile && !oldMobile.entryId, `before mobile: expected pinned footer, got ${JSON.stringify(oldMobile)}`);
      await snap(mobile, "before-mobile-recent");
    } else {
      const newMobile = mobileState.strips.find((strip) => strip.text.includes(NEW_TEXT));
      assert(newMobile && newMobile.entryId === "thread-message-u_recent", `after mobile: receipt should be anchored, got ${JSON.stringify(newMobile)}`);
      assert(!mobileState.hasOld, "after mobile: old stale receipt must not be visible");
      await snap(mobile, "after-mobile-recent");
    }
    await mobile.send("Page.close", {}, mobile.sessionId).catch(() => undefined);
  } finally {
    for (const fn of cleanup) {
      try {
        await fn();
      } catch {
        // best effort
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
