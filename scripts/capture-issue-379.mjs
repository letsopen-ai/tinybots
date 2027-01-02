#!/usr/bin/env node
// Captures issue #379 scheduled-task states from the built web app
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
const OUT_DIR = path.join(ROOT, "docs", "screenshots", "issue-379");
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const log = (msg) => console.log(`[issue-379] ${msg}`);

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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinybots-issue379-"));
  const cleanup = [];

  try {
    const now = Date.now();
    const botId = "bot_issue379";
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

    // Open Routines management inside the Bots panel.
    await h.clickAria("Bots");
    await page.waitFor(`!!document.querySelector('[aria-label="Sunny settings"]')`, { label: "Bots panel" });
    await sleep(250);
    await h.clickAria("Sunny settings");
    await page.waitFor(`!!document.querySelector('[aria-label="Sunny settings pages"]')`, { label: "bot settings" });
    await sleep(200);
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

    // 1. New routine form opens with origin-chat selected and a valid active chat preselected.
    await h.clickButtonByText("New routine for Sunny", { exact: false });
    await page.waitFor(`document.body.innerText.includes("Where it runs")`, { label: "new routine form" });
    await sleep(350);
    await h.fill("Routine name", "Evening wind-down");
    await h.fill("Routine prompt", "Send a short evening summary of tomorrow's plan and anything I should book.");
    await sleep(300);
    const defaultState = await page.evaluate(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).filter(visible).at(-1);
      const btns = Array.from(dialog.querySelectorAll('button'));
      const existing = btns.find((b) => (b.innerText || '').trim() === 'An existing chat');
      const own = btns.find((b) => (b.innerText || '').trim() === 'Its own new chat');
      const select = dialog.querySelector('[aria-label="Chat to run in"]');
      const rect = dialog.getBoundingClientRect();
      return {
        text: dialog.innerText,
        existingPressed: existing?.getAttribute('aria-pressed'),
        ownPressed: own?.getAttribute('aria-pressed'),
        selectValue: select?.value,
        selectVisible: !!select && visible(select),
        inside: rect.left >= -1 && rect.right <= innerWidth + 1 && rect.top >= -1 && rect.bottom <= innerHeight + 1,
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      };
    })()`);
    assert(defaultState.existingPressed === "true" && defaultState.ownPressed === "false", `origin-chat not selected by default: ${JSON.stringify(defaultState)}`);
    assert(defaultState.selectVisible && defaultState.selectValue === "ses_tokyo", `default chat not preselected: ${JSON.stringify(defaultState)}`);
    assert(defaultState.text.includes("Runs in place in the selected chat"), "origin mode helper copy missing");
    assert(defaultState.inside && !defaultState.overflowX, `default form layout wrong: ${JSON.stringify(defaultState)}`);
    await snap("default-origin-chat-desktop");

    // 2. Explicit own-chat choice still works: no chat picker, dedicated-chat copy.
    await h.clickButtonByText("Its own new chat");
    await sleep(250);
    const ownState = await page.evaluate(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).filter(visible).at(-1);
      const btns = Array.from(dialog.querySelectorAll('button'));
      const existing = btns.find((b) => (b.innerText || '').trim() === 'An existing chat');
      const own = btns.find((b) => (b.innerText || '').trim() === 'Its own new chat');
      return {
        text: dialog.innerText,
        existingPressed: existing?.getAttribute('aria-pressed'),
        ownPressed: own?.getAttribute('aria-pressed'),
        hasSelect: !!dialog.querySelector('[aria-label="Chat to run in"]'),
      };
    })()`);
    assert(ownState.ownPressed === "true" && ownState.existingPressed === "false", `own-chat not selected: ${JSON.stringify(ownState)}`);
    assert(!ownState.hasSelect, "chat picker should be hidden for own-chat");
    assert(ownState.text.includes("Creates and reuses its own dedicated chat"), "own mode helper copy missing");
    await snap("own-chat-selected-desktop");
    await h.clickDialogButton("New routine", "Cancel");
    await page.waitFor(`document.body.innerText.includes("New routine for Sunny")`, { label: "back to routines list" });
    await sleep(300);
    await page.send("Page.close", {}, page.sessionId).catch(() => undefined);

    // Mobile (390x844): the new routine form defaults to origin-chat with a preselected active chat.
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
    await sleep(350);
    await mh.fill("Routine name", "Evening wind-down");
    await mh.fill("Routine prompt", "Send a short evening summary of tomorrow's plan.");
    await sleep(350);
    const mobileDefault = await mp.evaluate(`(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const form = document.querySelector('form.routineForm');
      const btns = Array.from((form ?? document).querySelectorAll('button'));
      const existing = btns.find((b) => (b.innerText || '').trim() === 'An existing chat');
      const own = btns.find((b) => (b.innerText || '').trim() === 'Its own new chat');
      const select = document.querySelector('[aria-label="Chat to run in"]');
      const rect = form?.getBoundingClientRect();
      return {
        text: form?.innerText ?? '',
        existingPressed: existing?.getAttribute('aria-pressed'),
        ownPressed: own?.getAttribute('aria-pressed'),
        selectValue: select?.value,
        selectVisible: !!select && visible(select),
        overflowX: document.documentElement.scrollWidth > innerWidth + 1,
        formVisible: !!rect && rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.right <= innerWidth + 1,
      };
    })()`);
    assert(mobileDefault.existingPressed === "true" && mobileDefault.ownPressed === "false", `mobile origin-chat not selected by default: ${JSON.stringify(mobileDefault)}`);
    assert(mobileDefault.selectVisible && mobileDefault.selectValue === "ses_tokyo", `mobile default chat not preselected: ${JSON.stringify(mobileDefault)}`);
    assert(mobileDefault.text.includes("Runs in place in the selected chat"), "mobile origin mode helper copy missing");
    assert(!mobileDefault.overflowX && mobileDefault.formVisible, `mobile default form layout wrong: ${JSON.stringify(mobileDefault)}`);
    await msnap("default-origin-chat-mobile");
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
    console.error(`[issue-379] FAILED: ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
