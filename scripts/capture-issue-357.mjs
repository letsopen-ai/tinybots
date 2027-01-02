#!/usr/bin/env node
// Captures real UI screenshots from the built web app (packages/web/dist) at
// phone (390x844) and desktop (1440x1000) viewports for issue #357, and runs
// live Chromium assertions (including video playback continuity across
// fullscreen and mobile layout overflow checks).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchChrome, sleep } from "./rehearsal/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "packages", "web");
const DIST_DIR = path.join(WEB_DIR, "dist");
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-357");
const FIXTURE_TIP = fs.readFileSync(
  path.join(ROOT, "scripts", "fixtures", "artifacts", "tip-calculator.html"),
  "utf8",
);

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-357] ${msg}`);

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

const SAMPLE_MARKDOWN = `# Release Notes — v0.9.0

Everything shipped this sprint focused on unifying embedded resource cards across desktop and mobile.

## Highlights

- **Compact top-right controls**: Download, fullscreen, and collapse/expand icons sit cleanly beside the filename without wide bottom pills.
- **Unified fullscreen overlay**: Markdown, plain text, images, videos, tables, and web artifacts all share the same title bar, close button, Escape dismissal, and focus restoration.
- **Seamless video playback**: Opening or closing fullscreen moves the live \`<video>\` host without reloading or resetting playback position.

> Mobile viewports (375–390px) were treated as the primary layout target so titles stay readable alongside the action cluster.

## Rollout Checklist

1. Verify React Aria modal focus restoration on Safari and Chrome.
2. Confirm no fullscreen trigger renders for offline, missing, errored, or oversized files.
3. Capture phone and desktop screenshots directly from the built app.

\`\`\`ts
export function canOpenFullscreen(kind: SharedFileKind, ready: boolean): boolean {
  return ready && FULLSCREEN_KINDS.has(kind);
}
\`\`\`

| Resource | Inline Controls | Fullscreen Mode |
| --- | --- | --- |
| Markdown / Text | Download, Expand, Chevron | Centered 70ch scrollable reader |
| Image | Download, Expand, Chevron | Dark backdrop, contain, click-outside closes |
| Video | Download, Expand, Chevron | Single element move, native controls kept |
| Web Artifact | Run/Stop, Source, Expand | In-place popover with shared top bar |
| Table | Expand | Existing React Aria table overlay |
`;

function generateMediaAssets(tempDir) {
  const pngPath = path.join(tempDir, "architecture-overview.png");
  const mp4Path = path.join(tempDir, "deploy-walkthrough.mp4");

  // Crisp 1280x720 geometric visual using ffmpeg (no external network assets).
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "smptehdbars=size=1280x720:rate=1",
      "-vf",
      "drawbox=x=80:y=80:w=1120:h=560:color=0x121820@0.88:t=fill," +
        "drawbox=x=120:y=140:w=300:h=160:color=0x05CA47@0.92:t=fill," +
        "drawbox=x=490:y=140:w=300:h=160:color=0x60A5FA@0.92:t=fill," +
        "drawbox=x=860:y=140:w=300:h=160:color=0xF6A35D@0.92:t=fill," +
        "drawbox=x=120:y=360:w=1040:h=220:color=0x26303D@0.95:t=fill," +
        "drawbox=x=150:y=395:w=420:h=36:color=0xE5E9ED@0.9:t=fill," +
        "drawbox=x=150:y=455:w=780:h=24:color=0x9CA6B2@0.8:t=fill," +
        "drawbox=x=150:y=498:w=640:h=24:color=0x9CA6B2@0.7:t=fill",
      "-frames:v",
      "1",
      pngPath,
    ],
    { stdio: "ignore" },
  );

  // Real playable 6-second H.264 MP4 video with moving test pattern & frame clock.
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=24:duration=6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      mp4Path,
    ],
    { stdio: "ignore" },
  );

  return {
    png: fs.readFileSync(pngPath),
    mp4: fs.readFileSync(mp4Path),
  };
}

function makeMessages(now) {
  const botId = "bot_sunny";
  const sessionId = "ses_issue357";
  const specBlock = (id, elements, root = "item") => ({
    id,
    type: "ui",
    spec: { root, elements },
  });

  return {
    botId,
    sessionId,
    messages: [
      {
        id: "m_user_1",
        sessionId,
        role: "user",
        text: "Share the release notes, diagram, walkthrough clip, pricing table, and tip calculator.",
        createdAt: now - 300_000,
      },
      {
        id: "m_md",
        sessionId,
        role: "assistant",
        text: "Here are the latest release notes.",
        blocks: [
          { id: "b_md_t", type: "text", markdown: "Here are the release notes for **v0.9.0**." },
          specBlock("b_md_c", {
            item: {
              type: "File",
              props: {
                fileId: "fl_md357",
                name: "release-notes-v0.9.0.md",
                caption: "Unified fullscreen & compact header controls summary.",
                kind: "markdown",
                size: Buffer.byteLength(SAMPLE_MARKDOWN),
                mime: "text/markdown",
              },
              children: [],
            },
          }),
        ],
        createdAt: now - 240_000,
      },
      {
        id: "m_img",
        sessionId,
        role: "assistant",
        text: "Architecture diagram attached.",
        blocks: [
          { id: "b_img_t", type: "text", markdown: "Updated system architecture diagram:" },
          specBlock("b_img_c", {
            item: {
              type: "File",
              props: {
                fileId: "fl_img357",
                name: "architecture-overview.png",
                caption: "High-resolution layout schematic.",
                kind: "image",
                size: 84_200,
                mime: "image/png",
              },
              children: [],
            },
          }),
        ],
        createdAt: now - 180_000,
      },
      {
        id: "m_vid",
        sessionId,
        role: "assistant",
        text: "Deploy walkthrough clip attached.",
        blocks: [
          { id: "b_vid_t", type: "text", markdown: "Short walkthrough recording:" },
          specBlock("b_vid_c", {
            item: {
              type: "File",
              props: {
                fileId: "fl_vid357",
                name: "deploy-walkthrough.mp4",
                caption: "Continuous playback test clip (6s).",
                kind: "video",
                size: 420_000,
                mime: "video/mp4",
              },
              children: [],
            },
          }),
        ],
        createdAt: now - 120_000,
      },
      {
        id: "m_table",
        sessionId,
        role: "assistant",
        text: "Comparison table.",
        blocks: [
          { id: "b_tbl_t", type: "text", markdown: "Here is the hosting plan comparison:" },
          specBlock("b_tbl_c", {
            item: {
              type: "Table",
              props: {
                caption: "Hosting plans",
                searchable: true,
                columns: ["Plan", "Price / mo", "Storage", "Support", "SLA"],
                rows: [
                  ["Starter", "$9", "20 GB", "Community forum", "99.5%"],
                  ["Team", "$29", "250 GB", "Priority email & chat", "99.9%"],
                  ["Business", "$99", "2 TB", "Dedicated engineer", "99.99%"],
                  ["Enterprise", "$349", "10 TB", "24/7 phone & Slack", "99.995%"],
                ],
              },
              children: [],
            },
          }),
        ],
        createdAt: now - 60_000,
      },
      {
        id: "m_art",
        sessionId,
        role: "assistant",
        text: "Interactive tip calculator.",
        blocks: [
          { id: "b_art_t", type: "text", markdown: "And an interactive tip calculator:" },
          {
            id: "b_art_c",
            type: "artifact",
            artifactId: "art_tip357",
            title: "Tip calculator",
            kind: "html",
            height: 300,
          },
        ],
        createdAt: now - 10_000,
      },
    ],
  };
}

function sendRangeBuffer(request, response, buffer, contentType) {
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1;
      const chunk = buffer.subarray(start, end + 1);
      response.writeHead(206, {
        "content-type": contentType,
        "content-range": `bytes ${start}-${end}/${buffer.length}`,
        "accept-ranges": "bytes",
        "content-length": String(chunk.length),
      });
      response.end(chunk);
      return;
    }
  }
  response.writeHead(200, {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "content-length": String(buffer.length),
  });
  response.end(buffer);
}

async function main() {
  assert(fs.existsSync(path.join(DIST_DIR, "index.html")), "Run pnpm --filter @tinybots/web build first");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-issue357-"));
  const cleanup = [];

  try {
    const { png, mp4 } = generateMediaAssets(tempDir);
    const mdBuf = Buffer.from(SAMPLE_MARKDOWN, "utf8");
    const now = Date.now();
    const { botId, sessionId, messages } = makeMessages(now);

    const files = {
      fl_md357: {
        meta: {
          fileId: "fl_md357",
          name: "release-notes-v0.9.0.md",
          mime: "text/markdown; charset=utf-8",
          size: mdBuf.length,
          kind: "markdown",
          mtimeMs: now - 300_000,
          durationMs: null,
          online: true,
          fileRelay: true,
        },
        body: mdBuf,
        contentType: "text/markdown; charset=utf-8",
      },
      fl_img357: {
        meta: {
          fileId: "fl_img357",
          name: "architecture-overview.png",
          mime: "image/png",
          size: png.length,
          kind: "image",
          mtimeMs: now - 200_000,
          durationMs: null,
          online: true,
          fileRelay: true,
        },
        body: png,
        contentType: "image/png",
      },
      fl_vid357: {
        meta: {
          fileId: "fl_vid357",
          name: "deploy-walkthrough.mp4",
          mime: "video/mp4",
          size: mp4.length,
          kind: "video",
          mtimeMs: now - 150_000,
          durationMs: 6000,
          online: true,
          fileRelay: true,
        },
        body: mp4,
        contentType: "video/mp4",
      },
    };

    const requireFromWeb = createRequire(path.join(WEB_DIR, "package.json"));
    const vite = await import(pathToFileURL(requireFromWeb.resolve("vite")).href);
    const loader = await vite.createServer({
      root: path.join(ROOT, "packages", "cloud"),
      configFile: false,
      logLevel: "error",
      appType: "custom",
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    cleanup.push(() => loader.close());
    const { artifactFrameResponse } = await loader.ssrLoadModule("/src/http/artifact-frame.ts");
    const { withSecurityHeaders } = await loader.ssrLoadModule("/src/http/security.ts");

    const bot = {
      id: botId,
      name: "Sunny",
      themeColor: "mint-deep",
      avatar: { glyph: "sun" },
      personality: "Helpful engineering companion.",
      soul: "## Purpose\nHelp ship clean, reliable software.",
      modelConnectionId: "ai_gateway",
      modelId: "default",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: "mac_studio",
      createdAt: now - 86_400_000,
      updatedAt: now - 10_000,
      activeRuns: [],
      activeRun: null,
    };
    const session = {
      id: sessionId,
      botId,
      title: "Unified resource previews",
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
      if (p.startsWith(`/api/bots/${botId}/files/`)) {
        const rest = p.slice(`/api/bots/${botId}/files/`.length).split("/");
        const fileId = rest[0];
        const entry = files[fileId];
        if (!entry) return json({ error: "not found" }, 404);
        if (rest[1] === "meta") return json(entry.meta);
        return sendRangeBuffer(request, response, entry.body, entry.contentType);
      }
      if (p === `/api/bots/${botId}/artifacts/art_tip357`) {
        const scheme = url.searchParams.get("scheme") === "dark" ? "dark" : "light";
        const res = withSecurityHeaders(
          artifactFrameResponse({ kind: "html", title: "Tip calculator", content: FIXTURE_TIP }, scheme),
          { artifactFrame: true },
        );
        response.writeHead(res.status, Object.fromEntries(res.headers));
        response.end(Buffer.from(await res.arrayBuffer()));
        return;
      }
      if (p === `/api/bots/${botId}/artifacts/art_tip357/source`) {
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(FIXTURE_TIP);
        return;
      }
      if (p === "/api/machines") {
        return json({
          machines: [
            {
              id: "mac_studio",
              name: "MacBook Pro",
              platform: "macos",
              online: true,
              lastSeen: now,
              state: "paired",
              bots: null,
              tools: [{ kind: "fs", def: { name: "fs_read" } }],
            },
          ],
        });
      }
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
      { label: "phone", width: 390, height: 844, mobile: true },
      { label: "desktop", width: 1440, height: 1000, mobile: false },
    ];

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
          "document.querySelectorAll('.replyFile').length === 3 && Boolean(document.querySelector('.artifactViewer'))",
          { label: `chat loaded (${vp.label})`, timeout: 8000 },
        )
        .catch(async (err) => {
          const snap = await page
            .evaluate("({ text: document.body.innerText.slice(0, 500), files: document.querySelectorAll('.replyFile').length, art: !!document.querySelector('.artifactViewer') })")
            .catch(String);
          throw new Error(`${err.message} — state=${JSON.stringify(snap)}`);
        });
      await page.waitFor("document.fonts.status === 'loaded'", { label: `fonts (${vp.label})` });
      // Wait for all 3 ReplyFile /meta calls to settle and render action clusters.
      await page.waitFor(
        "document.querySelectorAll('.replyFile .replyCardActions').length === 3",
        { label: `file clusters ready (${vp.label})` },
      );
      await sleep(250);

      // Layout integrity assertion: no horizontal overflow and every action cluster fits inside its card.
      const layout = await page.evaluate(`(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const clusters = Array.from(document.querySelectorAll('.replyCardActions, .artifactActions')).map((el) => {
          const card = el.closest('.replyFile, .artifactViewer');
          const r = el.getBoundingClientRect();
          const cr = card.getBoundingClientRect();
          return {
            rightClipped: r.right > cr.right + 1,
            leftClipped: r.left < cr.left - 1,
            width: Math.round(r.width),
            cardWidth: Math.round(cr.width),
          };
        });
        return { overflow, clusters };
      })()`);
      assert(!layout.overflow, `${vp.label}: horizontal overflow detected`);
      for (const c of layout.clusters) {
        assert(!c.rightClipped && !c.leftClipped, `${vp.label}: action cluster clipped: ${JSON.stringify(c)}`);
      }
      log(`layout check ok (${vp.label}): ${JSON.stringify(layout.clusters)}`);

      const scrollToSelector = async (sel) => {
        await page.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          el?.scrollIntoView({ block: 'center', behavior: 'instant' });
        })()`);
        await sleep(200);
      };

      // 1. Markdown card collapsed
      await scrollToSelector(".replyFile[data-kind='markdown']");
      await page.screenshot(path.join(OUT_DIR, `markdown-collapsed-${vp.label}.png`));

      // 2. Markdown card expanded
      await page.clickByAria("Expand release-notes-v0.9.0.md");
      await page.waitFor("Boolean(document.querySelector('.replyMediaMarkdown'))", { label: "md expanded" });
      await scrollToSelector(".replyFile[data-kind='markdown']");
      await sleep(200);
      await page.screenshot(path.join(OUT_DIR, `markdown-expanded-${vp.label}.png`));

      // 3. Markdown fullscreen
      await page.clickByAria("Fullscreen preview: release-notes-v0.9.0.md");
      await page.waitFor("Boolean(document.querySelector('.resourceFullscreenMarkdown'))", { label: "md fullscreen" });
      await sleep(250);
      await page.screenshot(path.join(OUT_DIR, `markdown-fullscreen-${vp.label}.png`));
      await page.clickByAria("Close release-notes-v0.9.0.md preview");
      await page.waitFor("!document.querySelector('.resourceFullscreen')", { label: "md fs closed" });
      await sleep(150);

      // 4. Image fullscreen
      await scrollToSelector(".replyFile[data-kind='image']");
      await page.clickByAria("Fullscreen preview: architecture-overview.png");
      await page.waitFor(
        "(() => { const img = document.querySelector('.resourceFullscreenImage'); return Boolean(img && img.complete && img.naturalWidth > 0); })()",
        { label: "image fullscreen loaded" },
      );
      await sleep(200);
      await page.screenshot(path.join(OUT_DIR, `image-fullscreen-${vp.label}.png`));
      await page.clickByAria("Close architecture-overview.png preview");
      await page.waitFor("!document.querySelector('.resourceFullscreen')", { label: "image fs closed" });
      await sleep(150);

      // 5. Video fullscreen (expand inline, start playback, verify continuity across fullscreen!)
      await scrollToSelector(".replyFile[data-kind='video']");
      await page.clickByAria("Expand deploy-walkthrough.mp4");
      await page.waitFor(
        "(() => { const v = document.querySelector('.replyFile[data-kind=\"video\"] video'); return Boolean(v && v.readyState >= 2); })()",
        { label: "video inline ready" },
      );
      const beforeTime = await page.evaluate(`(async () => {
        const v = document.querySelector('.replyFile[data-kind="video"] video');
        v.muted = true;
        v.__tinybotsMarker = 'same-video-node';
        await v.play();
        await new Promise((r) => setTimeout(r, 400));
        return v.currentTime;
      })()`);
      assert(beforeTime > 0.1, `${vp.label}: video did not advance before fullscreen (${beforeTime})`);
      await page.clickByAria("Fullscreen preview: deploy-walkthrough.mp4");
      await page.waitFor("Boolean(document.querySelector('.resourceFullscreenBody-video video'))", {
        label: "video fullscreen mounted",
      });
      const duringCheck = await page.evaluate(`(async () => {
        const v = document.querySelector('.resourceFullscreenBody-video video');
        const same = v?.__tinybotsMarker === 'same-video-node';
        const t1 = v?.currentTime ?? 0;
        await new Promise((r) => setTimeout(r, 450));
        const t2 = v?.currentTime ?? 0;
        return { same, t1, t2, paused: v?.paused, controls: v?.controls };
      })()`);
      assert(
        duringCheck.same && duringCheck.t1 >= beforeTime - 0.05 && duringCheck.t2 > duringCheck.t1 && duringCheck.controls,
        `${vp.label}: video did not continue seamlessly in fullscreen: before=${beforeTime}, during=${JSON.stringify(duringCheck)}`,
      );
      await page.screenshot(path.join(OUT_DIR, `video-fullscreen-${vp.label}.png`));
      await page.clickByAria("Close deploy-walkthrough.mp4 preview");
      await page.waitFor("!document.querySelector('.resourceFullscreen')", { label: "video fs closed" });
      const afterCheck = await page.evaluate(`(() => {
        const v = document.querySelector('.replyFile[data-kind="video"] video');
        return { same: v?.__tinybotsMarker === 'same-video-node', time: v?.currentTime ?? 0 };
      })()`);
      assert(
        afterCheck.same && afterCheck.time >= duringCheck.t2 - 0.05,
        `${vp.label}: video reset when closing fullscreen: ${JSON.stringify(afterCheck)}`,
      );
      await page.evaluate("document.querySelector('.replyFile[data-kind=\"video\"] video')?.pause()");
      log(`video continuity ok (${vp.label}): before=${beforeTime.toFixed(2)}s -> fs=${duringCheck.t1.toFixed(2)}s..${duringCheck.t2.toFixed(2)}s -> back=${afterCheck.time.toFixed(2)}s`);

      // 6. Table fullscreen regression
      await scrollToSelector(".replyTableBlock");
      await page.clickByAria("Fullscreen table preview: Hosting plans");
      await page.waitFor("Boolean(document.querySelector('.tablePreview'))", { label: "table fullscreen" });
      await sleep(200);
      await page.screenshot(path.join(OUT_DIR, `table-fullscreen-${vp.label}.png`));
      await page.clickByAria("Close table preview");
      await page.waitFor("!document.querySelector('.tablePreview')", { label: "table fs closed" });
      await sleep(150);

      // 7. Web artifact icon cluster (running state so Stop/Source/Fullscreen icons and iframe show)
      await scrollToSelector(".artifactViewer");
      await page.clickByText("Run");
      await page.waitFor(
        "(() => { const f = document.querySelector('.artifactFrame'); return Boolean(f && f.getBoundingClientRect().height > 180); })()",
        { label: "artifact running" },
      );
      await scrollToSelector(".artifactViewer");
      await sleep(300);
      await page.screenshot(path.join(OUT_DIR, `artifact-cluster-${vp.label}.png`));

      // 8. Web artifact fullscreen
      await page.clickByAria("Fullscreen preview: Tip calculator");
      await page.waitFor("Boolean(document.querySelector('.artifactViewer.full .resourceFullscreenBar'))", {
        label: "artifact fullscreen",
      });
      await sleep(300);
      await page.screenshot(path.join(OUT_DIR, `artifact-fullscreen-${vp.label}.png`));
      await page.clickByAria("Close Tip calculator preview");
      await page.waitFor("!document.querySelector('.artifactViewer.full')", { label: "artifact fs closed" });

      await page.send("Page.close", {}, page.sessionId).catch(() => undefined);
    }

    log(`captured all 16 screenshots in ${path.relative(ROOT, OUT_DIR)}`);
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
    console.error(`[issue-357] FAILED: ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
