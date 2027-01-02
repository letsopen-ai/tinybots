#!/usr/bin/env node
// Captures issue #372 scheduled-task states from the built web app
// (packages/web/dist) against a tiny local mock API. No network access.

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, sleep } from "./rehearsal/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "packages", "web", "dist");
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-372");
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-372] ${msg}`);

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
    async clickDialogButton(dialogText, buttonText) {
      const ok = await page.evaluate(`(() => {
        const visible = ${visible};
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(visible);
        const dialog = dialogs.reverse().find((d) => (d.innerText || '').includes(${JSON.stringify(dialogText)}));
        if (!dialog) return false;
        const els = Array.from(dialog.querySelectorAll('button, [role="button"]'));
        const el = els.find((e) => visible(e) && ((e.innerText || '').trim() === ${JSON.stringify(buttonText)} || (e.textContent || '').trim() === ${JSON.stringify(buttonText)}));
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`);
      if (!ok) throw new Error(`dialog button not found: ${dialogText} / ${buttonText}`);
      await sleep(300);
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
      await sleep(120);
    },
    async visibleDialogText() {
      return page.evaluate(`(() => Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(${visible}).map((e) => e.innerText).join('\\n---\\n'))()`);
    },
  };
}

async function main() {
  assert(fs.existsSync(path.join(DIST_DIR, "index.html")), "Run pnpm --filter @tinybots/web build first");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-issue372-"));
  const cleanup = [];

  try {
    const now = Date.now();
    const botId = "bot_issue372";
    const tokyo = {
      id: "ses_tokyo",
      botId,
      title: "Tokyo trip planning",
      kind: "chat",
      archivedAt: null,
      lastOpenedAt: now - 5_000,
      createdAt: now - 864_000_000,
      updatedAt: now - 5_000,
    };
    const notes = {
      id: "ses_notes",
      botId,
      title: "Weekend ideas",
      kind: "chat",
      archivedAt: null,
      lastOpenedAt: now - 60_000,
      createdAt: now - 432_000_000,
      updatedAt: now - 60_000,
    };
    const morning = {
      id: "ses_morning",
      botId,
      title: "Morning brief",
      kind: "chat",
      archivedAt: null,
      lastOpenedAt: now - 3_600_000,
      createdAt: now - 172_800_000,
      updatedAt: now - 3_600_000,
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
    const routine = (patch) => ({
      botId,
      schedule: { kind: "daily", time: "09:00" },
      scheduleText: "every day at 09:00",
      timeZone: "Asia/Shanghai",
      prompt: "Check the latest details and tell me what changed.",
      runIn: "own-chat",
      enabled: true,
      nextRunAt: now + 3_600_000,
      lastRunAt: now - 43_200_000,
      lastOutcome: "finished",
      lastReason: null,
      sessionId: null,
      createdAt: now - 200_000_000,
      ...patch,
    });
    const routines = [
      routine({
        id: "rt_flight",
        name: "Flight price check",
        prompt: "Check Shanghai to Tokyo fares and flag anything under ¥2,800.",
        runIn: "origin-chat",
        sessionId: tokyo.id,
        schedule: { kind: "daily", time: "09:00" },
        scheduleText: "every day at 09:00",
        nextRunAt: now + 3_600_000,
        createdAt: now - 300_000_000,
      }),
      routine({
        id: "rt_hotel",
        name: "Hotel price watch",
        prompt: "Watch the shortlist in Shinjuku and report price drops.",
        runIn: "origin-chat",
        sessionId: tokyo.id,
        schedule: { kind: "weekdays", days: [1, 2, 3, 4, 5], time: "18:30" },
        scheduleText: "every weekday at 18:30",
        nextRunAt: now + 7_200_000,
        createdAt: now - 250_000_000,
      }),
      routine({
        id: "rt_morning",
        name: "Morning brief",
        prompt: "Summarize today's calendar and weather.",
        runIn: "own-chat",
        sessionId: morning.id,
        nextRunAt: now + 10_800_000,
        createdAt: now - 150_000_000,
      }),
    ];
    const messages = [];
    const session = (sid) => [tokyo, notes, morning].find((s) => s.id === sid);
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
      if (p === `/api/bots/${botId}/sessions`) return json({ sessions: [tokyo, notes, morning] });
      const msgMatch = p.match(new RegExp(`^/api/bots/${botId}/sessions/([^/]+)/messages$`));
      if (msgMatch) {
        return json({
          session: session(msgMatch[1]),
          messages: msgMatch[1] === tokyo.id ? [
            { id: "u1", sessionId: tokyo.id, role: "user", runId: "r1", text: "Help me plan the Tokyo trip and keep an eye on flights and hotels.", createdAt: now - 600_000 },
            { id: "a1", sessionId: tokyo.id, role: "assistant", runId: "r1", text: "I'll keep both watches here in this chat: flight fares every morning and your Shinjuku hotel shortlist on weekday evenings. I'll only message when something worth acting on changes.", createdAt: now - 590_000 },
          ] : [],
          activeRun: null,
          lastSeq: 2,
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
        if (p.includes("/routines")) return json({ routines });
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

    const page = await chrome.newPage({ width: 1440, height: 1000, mobile: false, newWindow: true });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, page.sessionId);
    await page.goto(baseUrl);
    await page.waitFor(
      `document.body.innerText.includes("Tokyo trip planning") && document.body.innerText.includes("Scheduled")`,
      { label: "app loaded with scheduled badge", timeout: 12000 },
    );
    await page.waitFor("document.fonts.status === 'loaded'", { label: "fonts" });
    await sleep(500);
    const h = clickableHelpers(page);

    const snap = async (name) => {
      const file = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot(file);
      log(`captured ${path.relative(ROOT, file)}`);
    };

    // 1. Sidebar Scheduled status on the bound chat (desktop).
    const sidebarState = await page.evaluate(`(() => {
      const aside = document.querySelector('aside, [role="complementary"]');
      const row = Array.from(document.querySelectorAll('.sessionRow')).find((r) => r.innerText.includes('Tokyo trip planning'));
      const badge = row?.querySelector('.sessionScheduledBadge');
      const rect = badge?.getBoundingClientRect();
      return {
        asideText: aside?.innerText ?? '',
        rowText: row?.innerText ?? '',
        badgeText: badge?.innerText ?? '',
        badgeVisible: !!rect && rect.width > 0 && rect.height > 0,
      };
    })()`);
    assert(sidebarState.rowText.includes("Scheduled"), `sidebar row missing Scheduled: ${JSON.stringify(sidebarState)}`);
    assert(sidebarState.badgeVisible, "sidebar Scheduled badge not visible");
    await snap("sidebar-scheduled-desktop");

    // 2. Archive confirmation warning naming/counting active bound tasks.
    await h.clickAria("Archive chat Tokyo trip planning");
    await page.waitFor(`!!document.querySelector('[role="alertdialog"]')`, { label: "archive warning", timeout: 5000 });
    await sleep(350);
    const warning = await page.evaluate(`(() => {
      const d = document.querySelector('[role="alertdialog"]');
      const r = d.getBoundingClientRect();
      return { text: d.innerText, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight };
    })()`);
    assert(warning.text.includes("2 active scheduled tasks"), `warning count missing: ${warning.text}`);
    assert(warning.text.includes("Flight price check") && warning.text.includes("Hotel price watch"), `warning names missing: ${warning.text}`);
    assert(warning.left >= 0 && warning.top >= 0 && warning.right <= warning.w + 1 && warning.bottom <= warning.h + 1, `warning dialog outside viewport: ${JSON.stringify(warning)}`);
    await snap("archive-warning-desktop");
    await h.clickButtonByText("Cancel", { within: '[role="alertdialog"]' });
    await page.waitFor(`!document.querySelector('[role="alertdialog"]')`, { label: "warning closed" });

    // Open Routines management inside the Bots panel.
    await h.clickAria("Bots");
    await page.waitFor(`!!document.querySelector('[aria-label="Sunny settings"]')`, { label: "Bots panel" });
    await sleep(250);
    await h.clickAria("Sunny settings");
    await page.waitFor(`!!document.querySelector('[aria-label="Sunny settings pages"]')`, { label: "bot settings" });
    await sleep(200);
    // Click the Routines page tab inside Bot settings.
    const clickedRoutines = await page.evaluate(`(() => {
      const group = document.querySelector('[aria-label="Sunny settings pages"]');
      const btns = Array.from((group ?? document).querySelectorAll('button'));
      const el = btns.find((b) => (b.innerText || '').trim() === 'Routines');
      if (!el) return false;
      el.click();
      return true;
    })()`);
    assert(clickedRoutines, "Routines page tab not found");
    await page.waitFor(`document.body.innerText.includes("New routine for Sunny")`, { label: "Routines page" });
    await sleep(300);

    // 3. Task creation + mode picker (existing chat selected).
    await h.clickButtonByText("New routine for Sunny", { exact: false });
    await page.waitFor(`document.body.innerText.includes("Where it runs")`, { label: "new routine form" });
    await sleep(300);
    await h.clickButtonByText("An existing chat");
    await sleep(250);
    await h.fill("Chat to run in", "ses_tokyo");
    await h.fill("Routine name", "Evening wind-down");
    await h.fill("Routine prompt", "Send a short evening summary of tomorrow's plan and anything I should book.");
    await sleep(300);
    const createState = await page.evaluate(`(() => {
      const text = Array.from(document.querySelectorAll('[role="dialog"]')).filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText).join('\\n');
      const select = document.querySelector('[aria-label="Chat to run in"]');
      const existing = Array.from(document.querySelectorAll('button')).find((b) => (b.innerText || '').trim() === 'An existing chat');
      return { text, selectValue: select?.value, existingPressed: existing?.getAttribute('aria-pressed') };
    })()`);
    assert(createState.existingPressed === "true", "existing-chat mode not selected");
    assert(createState.selectValue === "ses_tokyo", `chat picker value wrong: ${JSON.stringify(createState)}`);
    assert(createState.text.includes("Runs in place in the selected chat"), "origin mode helper copy missing");
    await snap("task-create-mode-desktop");
    // Close the create form (Cancel in the form dialog).
    await h.clickDialogButton("New routine", "Cancel");
    await page.waitFor(`document.body.innerText.includes("New routine for Sunny")`, { label: "back to routines list" });
    await sleep(350);

    // 4. Task detail/edit view shows Scheduled status and bound chat.
    await h.clickAria("Edit Flight price check");
    await page.waitFor(`document.body.innerText.includes("Runs in Tokyo trip planning")`, { label: "routine detail" });
    await sleep(350);
    const detail = await page.evaluate(`(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((e) => e.getBoundingClientRect().width > 0);
      const text = dialogs.map((d) => d.innerText).join('\\n');
      const banner = document.querySelector('.routineStatusBanner');
      const r = banner?.getBoundingClientRect();
      return { text, banner: banner?.innerText ?? '', visible: !!r && r.width > 0 && r.height > 0 };
    })()`);
    assert(detail.visible && detail.banner.includes("Scheduled") && detail.banner.includes("Runs in Tokyo trip planning"), `detail Scheduled banner missing: ${JSON.stringify(detail)}`);
    await snap("task-detail-scheduled-desktop");
    await h.clickDialogButton("Edit routine", "Cancel");
    await sleep(300);

    // Capture the Routines list too, showing the in-place marker among tasks.
    const listState = await page.evaluate(`document.body.innerText`);
    assert(listState.includes("Scheduled · runs in Tokyo trip planning"), "routines list missing Scheduled marker");
    await snap("routines-list-desktop");

    await page.send("Page.close", {}, page.sessionId).catch(() => undefined);

    // Mobile (390x844): archive warning from the chat menu, plus creation mode and task detail.
    const mp = await chrome.newPage({ width: 390, height: 844, mobile: true, newWindow: true });
    await mp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, mp.sessionId);
    await mp.goto(baseUrl);
    await mp.waitFor(`document.body.innerText.includes("Tokyo trip planning")`, { label: "mobile app loaded", timeout: 12000 });
    await mp.waitFor("document.fonts.status === 'loaded'", { label: "mobile fonts" });
    await sleep(450);
    const mh = clickableHelpers(mp);
    const msnap = async (name) => {
      const file = path.join(OUT_DIR, `${name}.png`);
      await mp.screenshot(file);
      log(`captured ${path.relative(ROOT, file)}`);
    };
    await mh.clickAria("Open chat menu, current Sunny");
    await mp.waitFor(`!!document.getElementById("mobile-chat-menu")`, { label: "mobile chat menu" });
    await sleep(250);
    await mh.clickButtonByText("Archive", { within: "#mobile-chat-menu" });
    await mp.waitFor(`!!document.querySelector('[role="alertdialog"]')`, { label: "mobile archive warning" });
    await sleep(300);
    const mwarn = await mp.evaluate(`(() => {
      const d = document.querySelector('[role="alertdialog"]');
      const r = d.getBoundingClientRect();
      return { text: d.innerText, left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight };
    })()`);
    assert(mwarn.text.includes("2 active scheduled tasks") && mwarn.text.includes("Hotel price watch"), `mobile warning text wrong: ${mwarn.text}`);
    assert(mwarn.left >= -1 && mwarn.right <= mwarn.w + 1 && mwarn.top >= -1 && mwarn.bottom <= mwarn.h + 1, `mobile warning outside viewport: ${JSON.stringify(mwarn)}`);
    await msnap("archive-warning-mobile");
    await mh.clickButtonByText("Cancel", { within: "[role=\"alertdialog\"]" });
    await mp.waitFor(`!document.querySelector('[role="alertdialog"]')`, { label: "mobile warning closed" });
    await sleep(250);

    // Jump to -> Bots -> Sunny -> Routines.
    await mh.clickAria("Jump to");
    await mp.waitFor(`document.body.innerText.includes("New chat with Sunny")`, { label: "jump sheet" });
    await sleep(250);
    const clickedMobileBots = await mp.evaluate(`(() => {
      const nav = document.querySelector('.mh-shortcuts');
      const el = Array.from(nav?.querySelectorAll('button') ?? []).find((b) => (b.innerText || '').trim() === 'Bots');
      if (!el) return false; el.click(); return true;
    })()`);
    assert(clickedMobileBots, "mobile Jump to Bots shortcut not found");
    await mp.waitFor(`!!document.querySelector('[aria-label="Sunny settings"]')`, { label: "mobile bots panel" });
    await sleep(300);
    await mh.clickAria("Sunny settings");
    await mp.waitFor(`!!document.querySelector('[aria-label="Sunny settings pages"]')`, { label: "mobile bot pages" });
    await sleep(250);
    const clickedMobileRoutines = await mp.evaluate(`(() => {
      const group = document.querySelector('[aria-label="Sunny settings pages"]');
      const el = Array.from(group?.querySelectorAll('button') ?? []).find((b) => (b.innerText || '').trim() === 'Routines');
      if (!el) return false; el.click(); return true;
    })()`);
    assert(clickedMobileRoutines, "mobile Routines tile not found");
    await mp.waitFor(`document.body.innerText.includes("New routine for Sunny")`, { label: "mobile routines page" });
    await sleep(350);

    await mh.clickButtonByText("New routine for Sunny", { exact: false });
    await mp.waitFor(`document.body.innerText.includes("Where it runs")`, { label: "mobile new routine form" });
    await sleep(300);
    await mh.clickButtonByText("An existing chat");
    await sleep(250);
    await mh.fill("Chat to run in", "ses_tokyo");
    await mh.fill("Routine name", "Evening wind-down");
    await mh.fill("Routine prompt", "Send a short evening summary of tomorrow's plan.");
    await sleep(350);
    const mobileCreate = await mp.evaluate(`(() => {
      const form = document.querySelector('[region], .routineForm') || document.querySelector('form.routineForm');
      const overflowX = document.documentElement.scrollWidth > innerWidth + 1;
      const sel = document.querySelector('[aria-label="Chat to run in"]');
      return { overflowX, selectValue: sel?.value, hasWhere: (form?.innerText || document.body.innerText).includes('Where it runs') };
    })()`);
    assert(!mobileCreate.overflowX, "mobile create page overflows horizontally");
    assert(mobileCreate.hasWhere && mobileCreate.selectValue === "ses_tokyo", `mobile create state wrong: ${JSON.stringify(mobileCreate)}`);
    await msnap("task-create-mode-mobile");
    await mh.clickDialogButton("New routine", "Cancel");
    await mp.waitFor(`document.body.innerText.includes("New routine for Sunny")`, { label: "mobile back to routines" });
    await sleep(300);
    await mh.clickAria("Edit Flight price check");
    await mp.waitFor(`document.body.innerText.includes("Runs in Tokyo trip planning")`, { label: "mobile routine detail" });
    await sleep(350);
    const mdetail = await mp.evaluate(`(() => {
      const banner = document.querySelector('.routineStatusBanner');
      const r = banner?.getBoundingClientRect();
      return { banner: banner?.innerText ?? '', visible: !!r && r.width > 0 && r.height > 0 && r.right <= innerWidth + 1, overflowX: document.documentElement.scrollWidth > innerWidth + 1 };
    })()`);
    assert(mdetail.visible && mdetail.banner.includes("Scheduled") && mdetail.banner.includes("Runs in Tokyo trip planning"), `mobile detail banner missing: ${JSON.stringify(mdetail)}`);
    assert(!mdetail.overflowX, "mobile detail overflows horizontally");
    await msnap("task-detail-scheduled-mobile");
    await mp.send("Page.close", {}, mp.sessionId).catch(() => undefined);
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
    console.error(`[issue-372] FAILED: ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
