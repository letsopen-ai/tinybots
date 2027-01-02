#!/usr/bin/env node
// Captures issue #364 chat states (desktop 1440x1000 + phone 390x844) from the
// built web app (packages/web/dist) against a tiny mock API.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, sleep } from "./rehearsal/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "packages", "web", "dist");
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-364");
const scenario = process.argv[2] === "empty" ? "empty" : "reply";

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-364:${scenario}] ${msg}`);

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

async function main() {
  assert(fs.existsSync(path.join(DIST_DIR, "index.html")), "Run pnpm --filter @tinybots/web build first");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `tinybots-issue364-${scenario}-`));
  const cleanup = [];

  try {
    const now = Date.now();
    const botId = "bot_issue364";
    const sessionId = "ses_issue364";
    const notice = {
      status: "notice",
      text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
      action: { label: "继续", message: "继续" },
    };
    const messages =
      scenario === "reply"
        ? [
            {
              id: "u_364",
              sessionId,
              role: "user",
              runId: "run_364",
              // A legacy persisted notice: the fixed web app must hide it now
              // that the same run already has a visible assistant reply.
              text: "帮我记录一下这个问题：手机端 chat 打开时偶尔闪一下。",
              outcome: notice,
              createdAt: now - 180_000,
            },
            {
              id: "a_364",
              sessionId,
              role: "assistant",
              runId: "run_364",
              text: "已记录为 #359：手机端 chat 打开时偶尔闪一下。我会先排查，有进展再告诉你。",
              toolUse: { used: 5, limit: 5 },
              createdAt: now - 172_000,
            },
          ]
        : [
            {
              id: "u_364",
              sessionId,
              role: "user",
              runId: "run_364",
              // Empty final reply: the notice + Continue recovery must remain.
              text: "帮我检查一下这个问题并直接修复。",
              outcome: notice,
              createdAt: now - 180_000,
            },
          ];

    const bot = {
      id: botId,
      name: "Nova",
      themeColor: "mint-deep",
      avatar: { glyph: "sun" },
      personality: "Helpful engineering companion.",
      soul: "## Purpose\nHelp ship clean, reliable software.",
      modelConnectionId: "ai_gateway",
      modelId: "default",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: now - 86_400_000,
      updatedAt: now - 10_000,
      activeRuns: [],
      activeRun: null,
    };
    const session = {
      id: sessionId,
      botId,
      title: scenario === "reply" ? "记录 #359" : "检查问题",
      kind: "chat",
      archivedAt: null,
      lastOpenedAt: now - 5_000,
      createdAt: now - 600_000,
      updatedAt: now - 5_000,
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
      if (p === `/api/bots/${botId}/sessions/${sessionId}/messages`) {
        return json({
          session,
          messages,
          activeRun: null,
          lastSeq: 1,
          memoryReceipts: [],
          soulReceipts: [],
          memoryBatches: [],
          memoryUses: [],
          approvals: [],
          secretRequests: [],
          queuedMessages: [],
        });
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
        if (p.includes("/routines")) return json({ routines: [] });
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

    const viewports = [
      { label: "desktop", width: 1440, height: 1000, mobile: false },
      { label: "mobile", width: 390, height: 844, mobile: true },
    ];
    const expectedText =
      scenario === "reply"
        ? "已记录为 #359：手机端 chat 打开时偶尔闪一下。我会先排查，有进展再告诉你。"
        : "帮我检查一下这个问题并直接修复。";

    for (const vp of viewports) {
      const page = await chrome.newPage({ width: vp.width, height: vp.height, mobile: vp.mobile, newWindow: true });
      await page.send(
        "Emulation.setEmulatedMedia",
        { features: [{ name: "prefers-color-scheme", value: "light" }] },
        page.sessionId,
      );
      await page.goto(baseUrl);
      await page
        .waitFor(
          `document.body.innerText.includes(${JSON.stringify(expectedText)})`,
          { label: `chat loaded (${vp.label})`, timeout: 8000 },
        )
        .catch(async (err) => {
          const snap = await page
            .evaluate("({ text: document.body.innerText.slice(0, 800) })")
            .catch(String);
          throw new Error(`${err.message} — state=${JSON.stringify(snap)}`);
        });
      await page.waitFor("document.fonts.status === 'loaded'", { label: `fonts (${vp.label})` });
      await sleep(400);

      const state = await page.evaluate(`(() => {
        const outcome = document.querySelector('.outcome');
        const buttons = Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim());
        return {
          outcome: outcome ? outcome.textContent : null,
          hasContinue: buttons.includes('继续'),
          text: document.body.innerText,
        };
      })()`);
      if (scenario === "reply") {
        assert(state.outcome === null, `${vp.label}: tool-call notice should be hidden, got ${JSON.stringify(state.outcome)}`);
        assert(!state.hasContinue, `${vp.label}: Continue should not be shown with a visible reply`);
        assert(state.text.includes("已记录为 #359"), `${vp.label}: visible reply missing`);
      } else {
        assert(
          state.outcome?.includes("这次对话已达到工具调用上限（5/5）"),
          `${vp.label}: empty-reply notice missing, got ${JSON.stringify(state.outcome)}`,
        );
        assert(state.hasContinue, `${vp.label}: Continue action missing for empty reply`);
        assert(!state.text.includes("已记录为 #359"), `${vp.label}: unexpected assistant reply`);
      }
      const file = path.join(
        OUT_DIR,
        scenario === "reply"
          ? `tool-call-limit-reply-${vp.label}.png`
          : `tool-call-limit-empty-${vp.label}.png`,
      );
      await page.screenshot(file);
      log(`captured ${path.relative(ROOT, file)} (${vp.width}x${vp.height})`);
      await page.send("Page.close", {}, page.sessionId).catch(() => undefined);
    }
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
    console.error(`[issue-364:${scenario}] FAILED: ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
