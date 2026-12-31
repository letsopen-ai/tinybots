import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../../../crates/tinybots-node/ui/app.js";
import { settings, snapshot } from "./fixtures.js";

const html = fs.readFileSync(
  path.resolve(process.cwd(), "../../crates/tinybots-node/ui/index.html"),
  "utf8"
);

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(() => {
  const proto = window.HTMLDialogElement && window.HTMLDialogElement.prototype;
  if (proto && typeof proto.showModal !== "function") {
    proto.showModal = function showModal() {
      this.open = true;
    };
    proto.close = function close() {
      this.open = false;
    };
  }
});

let running = [];
afterEach(() => {
  for (const app of running) app.stop();
  running = [];
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

function setup(initialState, initialActivity = [], options = {}) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  let state = initialState;
  let activity = initialActivity;
  const grantOnRequest = options.grantOnRequest !== false;
  const calls = [];
  const invoke = vi.fn(async (command, args) => {
    calls.push({ command, args });
    switch (command) {
      case "get_state":
      case "refresh_permissions":
        return state;
      case "recent_activity":
        return activity;
      case "bot_presence":
        return options.presence || [];
      case "get_version":
        return "0.1.0";
      case "get_about":
        return { version: "0.1.0", notices: "Notices text" };
      case "save_settings":
        state = { ...state, settings: args.settings };
        return state;
      case "request_accessibility":
        if (options.requestError) throw new Error(options.requestError);
        if (grantOnRequest) {
          state = {
            ...state,
            permissions: { ...state.permissions, accessibility: true },
          };
        }
        return state;
      case "request_screen_recording":
        if (options.requestError) throw new Error(options.requestError);
        if (grantOnRequest) {
          state = {
            ...state,
            permissions: { ...state.permissions, screen_recording: true },
          };
        }
        return state;
      case "reopen_app":
        return undefined;
      case "reload_settings":
        state = { ...state, settings_broken: false, settings_damaged: false, settings_error: null };
        return state;
      case "dismiss_full_disk_access_step":
        state = { ...state, show_full_disk_access_step: false };
        return state;
      case "stop":
        state = { ...state, paused: true };
        return state;
      case "resume":
        state = { ...state, paused: false };
        return state;
      case "unpair":
        state = snapshot({
          platform: state.platform,
          is_macos: state.is_macos,
          hostname: state.hostname,
          paired: false,
          hub_address: null,
          machine_id: null,
        });
        return state;
      case "pair":
        state = snapshot({
          platform: state.platform,
          is_macos: state.is_macos,
          hostname: state.hostname,
          hub_address: args.hubAddress,
        });
        return state;
      default:
        return state;
    }
  });
  const app = createApp({
    doc: document,
    win: window,
    invoke,
    invokeWindow: options.invokeWindow,
  });
  running.push(app);
  app.start();
  return {
    app,
    calls,
    invoke,
    invokeWindow: options.invokeWindow,
    setState(next) {
      state = next;
    },
    setActivity(next) {
      activity = next;
    },
  };
}

describe("desktop window", () => {
  it("shows the approved online panel, tiles and empty activity", async () => {
    setup(snapshot());
    await tick();
    expect(document.getElementById("panelHeadline").textContent).toBe(
      "Bots can use this Mac."
    );
    expect(document.getElementById("panelBody").textContent).toBe(
      "Nothing is running right now."
    );
    expect(document.getElementById("tile-files-state").textContent).toBe("2 blocked");
    expect(document.getElementById("tile-agents-state").textContent).toBe("Off");
    expect(document.getElementById("activity").textContent).toContain("Nothing yet.");
    expect(document.getElementById("panelActions").textContent).toContain("Stop all bots");
  });

  it("labels a test copy and never labels the installed app", async () => {
    const view = setup(snapshot());
    await tick();
    const banner = document.getElementById("testBuildBanner");
    expect(banner.hidden).toBe(true);
    view.app.stop();
    setup(snapshot({ test_build: true, paired: false }));
    await tick();
    expect(document.getElementById("testBuildBanner").hidden).toBe(false);
    expect(document.getElementById("testBuildBanner").textContent).toContain("Test copy");
  });

  it("moves the window from the panel and stage but not from controls", async () => {
    const invokeWindow = vi.fn(async () => {});
    setup(snapshot(), [], { invokeWindow });
    await tick();
    const headline = document.getElementById("panelHeadline");
    headline.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 120, clientY: 120 })
    );
    expect(invokeWindow).toHaveBeenCalledWith("start_dragging");

    invokeWindow.mockClear();
    document.getElementById("tile-files").dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 120, clientY: 120 })
    );
    expect(invokeWindow).not.toHaveBeenCalled();

    invokeWindow.mockClear();
    document.getElementById("activity").dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 120, clientY: 320 })
    );
    expect(invokeWindow).not.toHaveBeenCalled();
  });

  it("zooms on a top-band double-click only", async () => {
    const invokeWindow = vi.fn(async () => {});
    setup(snapshot(), [], { invokeWindow });
    await tick();
    document.getElementById("stageScroll").dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true, button: 0, clientX: 500, clientY: 10 })
    );
    expect(invokeWindow).toHaveBeenCalledWith("internal_toggle_maximize");

    invokeWindow.mockClear();
    document.getElementById("panelHeadline").dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true, button: 0, clientX: 120, clientY: 120 })
    );
    expect(invokeWindow).not.toHaveBeenCalled();
  });

  it("opens a detail view from the keyboard and returns focus to its tile on back", async () => {
    setup(snapshot());
    await tick();
    document.getElementById("tile-files").click();
    expect(document.getElementById("detailView").hidden).toBe(false);
    expect(document.getElementById("detailTitle").textContent).toBe("Files");
    expect(document.activeElement.id).toBe("backBtn");
    document.getElementById("backBtn").click();
    expect(document.getElementById("detailView").hidden).toBe(true);
    expect(document.activeElement.id).toBe("tile-files");
  });

  it("does not draw the Back focus ring after a mouse click", async () => {
    setup(snapshot());
    await tick();
    document.getElementById("tile-files").dispatchEvent(
      new MouseEvent("click", { bubbles: true, detail: 1 })
    );
    expect(document.activeElement.id).toBe("detailTitle");
    expect(document.activeElement.id).not.toBe("backBtn");
  });

  it("opens Settings with the connected address and notices", async () => {
    const { app } = setup(snapshot());
    await tick();
    app.openSettings();
    expect(document.getElementById("settingsView").hidden).toBe(false);
    expect(document.getElementById("settingsHub").textContent).toBe(
      "https://hub.example.com"
    );
    expect(document.getElementById("settingsComputer").textContent).toBe("Test Mac");
    document.getElementById("showNoticesBtn").click();
    await tick();
    expect(document.getElementById("aboutNotices").textContent).toBe("Notices text");
  });

  it("turns on every installed agent with one button and leaves the rest off", async () => {
    const { app, calls } = setup(snapshot({ pi_found: false }));
    await tick();
    app.openDetail("agents");
    const button = [...document.querySelectorAll("#detailBody button")].find(
      (item) => item.textContent === "Turn on all installed agents"
    );
    button.click();
    await tick();
    const saved = calls.find((call) => call.command === "save_settings").args.settings.agents;
    expect(saved).toMatchObject({
      codex: true,
      claude: true,
      antigravity: true,
      opencode: true,
      pi: false,
      grok: true,
    });
    await tick();
    expect(document.getElementById("detailBody").textContent).not.toContain(
      "Turn on all installed agents"
    );
  });

  it("lets agents use the owner's setup by default, with a switch to turn it off", async () => {
    const { app, calls } = setup(snapshot());
    await tick();
    app.openDetail("agents");
    const find = () => document.querySelector('[data-focus-key="switch-ownSetup"]');
    expect(find().getAttribute("aria-checked")).toBe("true");
    expect(document.getElementById("detailBody").textContent).toContain(
      "Claude skips settings that come with a project folder. Codex uses them in folders you already trust in Codex."
    );
    find().click();
    await tick();
    await tick();
    expect(calls.at(-1).args.settings.agents.use_own_setup).toBe(false);
    expect(find().getAttribute("aria-checked")).toBe("false");
    find().click();
    await tick();
    await tick();
    expect(calls.at(-1).args.settings.agents.use_own_setup).toBe(true);
  });

  it("shows and saves both time limits, and refuses a bad value", async () => {
    const { app, calls } = setup(snapshot());
    await tick();
    for (const [group, start, max, next] of [
      ["commands", "10", 120, 90],
      ["agents", "30", 240, 180],
    ]) {
      app.openDetail(group);
      const input = document.querySelector(`[data-focus-key="time-${group}"]`);
      expect(input.value).toBe(start);
      const message = () => document.querySelector(`[data-message="time-${group}"]`).textContent;
      const submit = (value) => {
        const live = document.querySelector(`[data-focus-key="time-${group}"]`);
        live.value = String(value);
        live.dispatchEvent(new Event("input", { bubbles: true }));
        live.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      };
      const before = calls.length;
      submit(max + 1);
      expect(message()).toBe(`Enter whole minutes from 1 to ${max}.`);
      expect(calls.length).toBe(before);
      submit(next);
      await tick();
      await tick();
      expect(calls.at(-1).args.settings[group].timeout_min).toBe(next);
      expect(message()).toBe("Saved.");
    }
  });

  it("says which part of settings.toml is damaged without closing the window", async () => {
    setup(
      snapshot({ settings_damaged: true, settings_error: "Commands are off: the section is damaged" })
    );
    await tick();
    const banner = document.getElementById("brokenBanner");
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("Part of settings.toml is damaged.");
    expect(banner.textContent).toContain("Commands are off");
  });

  it("keeps command validation and typed text across a poll", async () => {
    const { app, setState } = setup(snapshot());
    await tick();
    app.openDetail("commands");
    const form = document.querySelector("#detailBody form");
    const input = form.querySelector("input");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(document.querySelector('[data-message="commands"]').textContent).toBe(
      "Enter a command name."
    );
    input.value = "git";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    setState(snapshot({ connected: false }));
    await app.refresh();
    await tick();
    expect(input.value).toBe("git");
    expect(document.getElementById("panelHeadline").textContent).toBe("Reconnecting…");
    expect(document.getElementById("detailTitle").textContent).toBe("Commands");
  });

  it("saves a setting from a detail switch", async () => {
    const { calls } = setup(snapshot());
    await tick();
    document.getElementById("tile-files").click();
    const sw = document.querySelector("#detailSwitch .sw");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    sw.click();
    await tick();
    const saved = calls.find((call) => call.command === "save_settings");
    expect(saved).toBeTruthy();
    expect(saved.args.settings.files.enabled).toBe(false);
  });

  it("offers one Allow action for missing screen permission", async () => {
    const { calls } = setup(
      snapshot({
        settings: settings({ screen: { enabled: true } }),
        screen: { state: "needs_permission", reason: null, driver_problem: null },
        permissions: {
          accessibility: false,
          screen_recording: false,
          full_disk_access: true,
        },
      })
    );
    await tick();
    expect(document.getElementById("panel").dataset.tone).toBe("apricot");
    expect(document.getElementById("panelHeadline").textContent).toBe(
      "Bots can’t click or see."
    );
    const allow = document.querySelector('[data-action="allow_accessibility"]');
    expect(allow).toBeTruthy();
    expect(document.querySelector('[data-action="allow_screen_recording"]')).toBeNull();
    allow.click();
    await tick();
    expect(calls.some((call) => call.command === "request_accessibility")).toBe(true);
  });

  it("keeps the Allow button useful after a refusal and shows the switch hint", async () => {
    const { calls } = setup(
      snapshot({
        settings: settings({ screen: { enabled: true } }),
        screen: { state: "needs_permission", reason: null, driver_problem: null },
        permissions: {
          accessibility: false,
          screen_recording: false,
          full_disk_access: true,
        },
      }),
      [],
      { grantOnRequest: false }
    );
    await tick();
    expect(document.getElementById("panelHint").hidden).toBe(true);

    document.querySelector('[data-action="allow_accessibility"]').click();
    await tick();
    expect(
      calls.filter((call) => call.command === "request_accessibility").length
    ).toBe(1);
    const hint = document.getElementById("panelHint");
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain("Switch on tinybots in the list");
    expect(hint.textContent).toContain("turn it off and on again");

    // macOS returns false silently after the first refusal; the button still
    // asks again instead of doing nothing.
    document.querySelector('[data-action="allow_accessibility"]').click();
    await tick();
    expect(
      calls.filter((call) => call.command === "request_accessibility").length
    ).toBe(2);
  });

  it("offers Reopen tinybots for Screen Recording only after returning still off", async () => {
    const { calls } = setup(
      snapshot({
        settings: settings({ screen: { enabled: true } }),
        screen: { state: "needs_permission", reason: null, driver_problem: null },
        permissions: {
          accessibility: true,
          screen_recording: false,
          full_disk_access: true,
        },
      }),
      [],
      { grantOnRequest: false }
    );
    await tick();
    document.getElementById("tile-screen").click();
    const allow = document.querySelector('[data-focus-key="allow-screen-recording"]');
    expect(allow).toBeTruthy();
    allow.click();
    await tick();
    const detail = document.getElementById("detailBody");
    expect(detail.textContent).toContain("Switch on tinybots in the list");
    expect(detail.textContent).toContain("turn it off and on again");
    expect(detail.textContent).not.toContain("reopen tinybots");
    expect(document.querySelector('[data-focus-key="reopen-allow-screen-recording"]')).toBeNull();

    window.dispatchEvent(new Event("focus"));
    await tick();
    await tick();
    expect(detail.textContent).toContain("reopen tinybots");
    expect(detail.textContent).not.toContain("turn it off and on again");
    expect(document.getElementById("panelHint").textContent).toContain("reopen tinybots");
    const reopen = document.querySelector('[data-focus-key="reopen-allow-screen-recording"]');
    expect(reopen).toBeTruthy();
    reopen.click();
    await tick();
    expect(calls.some((call) => call.command === "reopen_app")).toBe(true);
  });

  it("turns the panel green again when the window returns with both permissions on", async () => {
    const granted = snapshot({
      settings: settings({ screen: { enabled: true } }),
      screen: { state: "ready", reason: null, driver_problem: null },
      permissions: {
        accessibility: true,
        screen_recording: true,
        full_disk_access: true,
      },
    });
    const { setState } = setup(
      snapshot({
        settings: settings({ screen: { enabled: true } }),
        screen: { state: "needs_permission", reason: null, driver_problem: null },
        permissions: {
          accessibility: true,
          screen_recording: false,
          full_disk_access: true,
        },
      }),
      [],
      { grantOnRequest: false }
    );
    await tick();
    document.querySelector('[data-action="allow_screen_recording"]').click();
    await tick();
    expect(document.getElementById("panelHint").hidden).toBe(false);

    setState(granted);
    window.dispatchEvent(new Event("focus"));
    await tick();
    await tick();
    expect(document.getElementById("panel").dataset.tone).toBe("mint");
    expect(document.getElementById("panelHint")).toBeNull();
    expect(document.querySelector('[data-action="allow_screen_recording"]')).toBeNull();
  });

  it("shows a plain error when System Settings cannot be opened", async () => {
    const message =
      "Could not open System Settings. Open System Settings → Privacy & Security → Screen Recording yourself.";
    setup(
      snapshot({
        settings: settings({ screen: { enabled: true } }),
        screen: { state: "needs_permission", reason: null, driver_problem: null },
        permissions: {
          accessibility: true,
          screen_recording: false,
          full_disk_access: true,
        },
      }),
      [],
      { grantOnRequest: false, requestError: message }
    );
    await tick();
    document.querySelector('[data-action="allow_screen_recording"]').click();
    await tick();
    const toast = document.getElementById("globalMessage");
    expect(toast.hidden).toBe(false);
    expect(document.getElementById("globalMessageText").textContent).toContain(
      "Privacy & Security → Screen Recording"
    );
  });

  it("marks Files Limited when Full Disk Access is off and opens its row", async () => {
    const { app, setState } = setup(
      snapshot({
        permissions: {
          accessibility: true,
          screen_recording: true,
          full_disk_access: false,
        },
      })
    );
    await tick();
    const tile = document.getElementById("tile-files");
    expect(document.getElementById("tile-files-state").textContent).toBe("Limited");
    expect(tile.className).toContain("warn");
    expect(tile.getAttribute("aria-label")).toBe("Files: Limited");
    tile.click();
    const body = document.getElementById("detailBody");
    expect(body.textContent).toContain("Full Disk Access is off");
    expect(body.textContent).toContain("Desktop, Documents and Mail");
    const open = body.querySelector('[data-focus-key="open-fda"]');
    expect(open).toBeTruthy();
    expect(open.textContent).toBe("Open System Settings");

    setState(
      snapshot({
        permissions: {
          accessibility: true,
          screen_recording: true,
          full_disk_access: true,
        },
      })
    );
    await app.refresh();
    await tick();
    expect(document.getElementById("tile-files-state").textContent).toBe("2 blocked");
    expect(tile.className).not.toContain("warn");
  });

  it("shows activity in plain words with an expandable error", async () => {
    const now = Date.now();
    const { app, setActivity } = setup(snapshot());
    await tick();
    setActivity([
      {
        timestamp_ms: now,
        bot: "Atlas",
        tool: "run_exec",
        result: "paused",
        error: "Stopped by you before it started.",
      },
      {
        timestamp_ms: now - 1000,
        bot: "Orbit",
        tool: "screenshot",
        result: "ok",
        error: null,
        count: 4,
      },
    ]);
    await app.refresh();
    await tick();
    const activity = document.getElementById("activity");
    expect(activity.textContent).toContain("Ran a command");
    expect(activity.textContent).toContain("Atlas, stopped by you");
    expect(activity.textContent).toContain("Used the screen · 4 times");
    expect(document.getElementById("activityTitle").textContent).toBe(
      "What they did today"
    );
    expect(activity.querySelector(".day")).toBeNull();
    const more = activity.querySelector(".actMore");
    expect(more).toBeTruthy();
    more.click();
    expect(activity.textContent).toContain("Stopped by you before it started.");
    expect(more.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows inline targets and expandable details on successful calls and keeps same-ms rows independent via call_id", async () => {
    const now = Date.now();
    const { app, setActivity } = setup(snapshot());
    await tick();
    setActivity([
      {
        call_id: "run_1:tc_read_a",
        timestamp_ms: now,
        bot: "nauty",
        origin: "chat",
        tool: "fs_read",
        result: "ok",
        duration_ms: 7,
        error: null,
        count: 1,
        detail: { path: "/Users/cnie/repo/alpha.ts" },
      },
      {
        call_id: "run_1:tc_read_b",
        timestamp_ms: now,
        bot: "nauty",
        origin: "chat",
        tool: "fs_read",
        result: "ok",
        duration_ms: 9,
        error: null,
        count: 1,
        detail: { path: "/Users/cnie/repo/beta.ts" },
      },
      {
        call_id: "run_1:tc_exec",
        timestamp_ms: now - 500,
        bot: "nauty",
        origin: "chat",
        tool: "run_exec",
        result: "stopped",
        duration_ms: 1400,
        error: "Stopped while running.",
        count: 1,
        detail: { cmd: "rg", cwd: "/Users/cnie/repo", args_count: 3 },
      },
    ]);
    await app.refresh();
    await tick();

    const rows = [...document.querySelectorAll("#activity .actRow")];
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector(".actTitle").textContent).toBe("Read alpha.ts");
    expect(rows[0].querySelector(".actBot").textContent).toBe("nauty · 7 ms");
    expect(rows[1].querySelector(".actTitle").textContent).toBe("Read beta.ts");
    expect(rows[2].querySelector(".actTitle").textContent).toBe("Ran rg");
    expect(rows[2].querySelector(".actBot").textContent).toBe("nauty, stopped while it ran");

    // Collapsed by default.
    const btn0 = rows[0].querySelector(".actMore");
    const btn1 = rows[1].querySelector(".actMore");
    const btn2 = rows[2].querySelector(".actMore");
    expect(btn0.getAttribute("aria-expanded")).toBe("false");
    expect(btn1.getAttribute("aria-expanded")).toBe("false");
    expect(rows[0].querySelector(".actDetails").hidden).toBe(true);

    // Expanding first same-ms row does NOT collide with second same-ms row.
    btn0.click();
    expect(btn0.getAttribute("aria-expanded")).toBe("true");
    expect(btn0.textContent).toBe("Hide details");
    expect(rows[0].querySelector(".actDetails").hidden).toBe(false);
    expect(rows[0].querySelector(".actDetails").textContent).toContain("/Users/cnie/repo/alpha.ts");
    expect(btn1.getAttribute("aria-expanded")).toBe("false");
    expect(rows[1].querySelector(".actDetails").hidden).toBe(true);

    // Error row shows both structured metadata and error text when expanded.
    btn2.click();
    const details2 = rows[2].querySelector(".actDetails");
    expect(details2.hidden).toBe(false);
    expect(details2.textContent).toContain("/Users/cnie/repo");
    expect(details2.querySelector(".actError").textContent).toBe("Stopped while running.");
  });


  it("lists background commands while they run", async () => {
    const command = {
      pid: 4242,
      bot: "Atlas",
      program: "npm",
      folder: "/work/site",
      started_ms: Date.now(),
    };
    const { app, setState } = setup(snapshot({ background_commands: [command] }));
    await tick();
    const box = document.getElementById("backgroundBox");
    expect(box.hidden).toBe(false);
    expect(box.querySelectorAll("li")).toHaveLength(1);
    expect(box.textContent).toContain("npm");
    expect(box.textContent).toContain("Atlas, in /work/site, process 4242");
    expect(document.getElementById("panelBody").textContent).toBe(
      "1 command is running in the background."
    );
    setState(snapshot());
    await app.refresh();
    await tick();
    expect(box.hidden).toBe(true);
    expect(document.getElementById("panelBody").textContent).toBe("Nothing is running right now.");
  });

  it("keeps activity focus and expanded details across a poll", async () => {
    const now = Date.now();
    const stopped = {
      timestamp_ms: now - 1000,
      bot: "Nova",
      tool: "run_exec",
      result: "paused",
      error: "You stopped this command before it started.",
    };
    const { app, setActivity } = setup(snapshot(), [stopped]);
    await tick();
    const more = document.querySelector(".actMore");
    more.click();
    more.focus();
    setActivity([
      {
        timestamp_ms: now,
        bot: "Atlas",
        tool: "screenshot",
        result: "ok",
        error: null,
      },
      stopped,
    ]);
    await app.refresh();
    await tick();
    const again = document.querySelector(".actMore");
    expect(again).toBeTruthy();
    expect(document.activeElement).toBe(again);
    expect(again.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("activity").textContent).toContain("Atlas");
  });

  it("accepts one pasted pairing link and keeps the two-field fallback", async () => {
    const { calls } = setup(snapshot({ paired: false }));
    await tick();
    expect(document.getElementById("pairTitle").textContent).toBe("Pair this Mac");
    expect(
      document.querySelector('label[for="pairingLink"]').textContent
    ).toBe("Pairing link");
    expect(document.getElementById("hubAddress")).toBeTruthy();
    expect(document.getElementById("pairingCode")).toBeTruthy();

    const link = "https://hub.example.com/#pair=K7M9-Q2X4-8RTV";
    document.getElementById("pairingLink").value = link;
    document.getElementById("pairForm").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    await tick();
    const pairCall = calls.find((call) => call.command === "pair");
    expect(pairCall.args).toEqual({ hubAddress: link, code: "" });
  });

  it("keeps Stop reachable while pairing waits on the keychain", async () => {
    const { invoke } = setup(snapshot({ paired: false }));
    await tick();
    let resolvePair;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePair = resolve;
        })
    );
    document.getElementById("hubAddress").value = "https://hub.example.com";
    document.getElementById("pairingCode").value = "K7M9-Q2X4-8RTV";
    document.getElementById("pairForm").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    await tick();
    const stop = document.querySelector('[data-action="stop"]');
    expect(stop).toBeTruthy();
    expect(stop.disabled).toBe(false);
    resolvePair(snapshot({ paired: true }));
    await tick();
  });

  it("keeps Stop reachable while unpair waits on the keychain", async () => {
    const { app, invoke } = setup(snapshot());
    await tick();
    app.openSettings();
    let resolveUnpair;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUnpair = resolve;
        })
    );
    document.getElementById("unpairBtn").click();
    await tick();
    document.getElementById("confirmOkBtn").click();
    await tick();
    const stop = document.querySelector('[data-action="stop"]');
    expect(stop).toBeTruthy();
    expect(stop.disabled).toBe(false);
    resolveUnpair(snapshot({ paired: false }));
    await tick();
  });

  it("keeps Stop in place and disabled while a stop is pending", async () => {
    const { invoke } = setup(snapshot());
    await tick();
    let rejectStop;
    invoke.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStop = reject;
        })
    );
    document.querySelector('[data-action="stop"]').click();
    await tick();
    const pending = document.querySelector('[data-action="stop"]');
    expect(pending).toBeTruthy();
    expect(pending.disabled).toBe(true);
    rejectStop(new Error("Keychain is busy."));
    await tick();
    await tick();
    const after = document.querySelector('[data-action="stop"]');
    expect(after).toBeTruthy();
    expect(after.disabled).toBe(false);
    expect(document.getElementById("globalMessageText").textContent).toContain(
      "Keychain is busy."
    );
  });

  it("shows a failed command save in the rebuilt detail", async () => {
    const { app, invoke } = setup(snapshot());
    await tick();
    app.openDetail("commands");
    const form = document.querySelector("#detailBody form");
    const input = form.querySelector("input");
    input.value = "git";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    invoke.mockRejectedValueOnce(new Error("The disk is full."));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    const message = document.querySelector('[data-message="commands"]');
    expect(message).toBeTruthy();
    expect(message.textContent).toBe("The disk is full.");
    expect(message.className).toContain("error");
  });

  it("drops the duplicate Today label but keeps older day headings", async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(12, 0, 0, 0);
    const { app, setActivity } = setup(snapshot());
    await tick();
    setActivity([]);
    await app.refresh();
    expect(document.getElementById("activityTitle").textContent).toBe(
      "What they did today"
    );
    setActivity([
      {
        timestamp_ms: yesterday.getTime(),
        bot: "Atlas",
        tool: "fs_read",
        result: "ok",
        error: null,
      },
    ]);
    await app.refresh();
    expect(document.getElementById("activityTitle").textContent).toBe("What they did");
    expect(document.querySelector("#activity .day").textContent).toBe("Yesterday");
  });

  it("confirms before unpairing", async () => {
    const { app, calls } = setup(snapshot());
    await tick();
    app.openSettings();
    document.getElementById("unpairBtn").click();
    await tick();
    const dialog = document.getElementById("confirmDialog");
    expect(dialog.open).toBe(true);
    expect(document.getElementById("confirmMessage").textContent).toContain(
      "removes its local credentials"
    );
    document.getElementById("confirmCancelBtn").click();
    await tick();
    expect(calls.some((call) => call.command === "unpair")).toBe(false);

    document.getElementById("unpairBtn").click();
    await tick();
    document.getElementById("confirmOkBtn").click();
    await tick();
    expect(calls.some((call) => call.command === "unpair")).toBe(true);
  });

  it("shows the Full Disk Access step before pairing", async () => {
    setup(snapshot({ paired: false, show_full_disk_access_step: true }));
    await tick();
    expect(document.getElementById("fdaView").hidden).toBe(false);
    expect(document.getElementById("mainView").hidden).toBe(true);
    expect(document.getElementById("panel").dataset.tone).toBe("apricot");
    expect(document.getElementById("panelActions").textContent).toContain(
      "Open System Settings"
    );
  });

  it("keeps the Full Disk Access action only in the left panel", async () => {
    setup(snapshot({ paired: false, show_full_disk_access_step: true }));
    await tick();
    expect(document.getElementById("fdaStepTitle").textContent).toBe(
      "Three quick steps"
    );
    expect(
      [...document.querySelectorAll("#fdaView button")].some(
        (button) => button.textContent === "Open System Settings"
      )
    ).toBe(false);
    expect(document.querySelector('#panelActions [data-action="open_fda"]')).toBeTruthy();
    expect(document.getElementById("notNowFdaBtn").textContent).toBe("Not now");
  });

  it("uses distinct right-hand pairing words and keeps one Reload", async () => {
    const { app } = setup(
      snapshot({ paired: false, show_full_disk_access_step: false })
    );
    await tick();
    expect(document.getElementById("pairTitle").textContent).toBe(
      "Pair this Mac"
    );
    expect(document.getElementById("pairBtn").textContent).toBe("Pair this Mac");

    app.stop();
    const broken = setup(snapshot({ settings_broken: true }));
    await tick();
    expect(document.getElementById("reloadSettingsBtn").hidden).toBe(true);
    expect(
      document.querySelector('#panelActions [data-action="reload_settings"]')
    ).toBeTruthy();
    broken.app.stop();
  });

  it("shows a Reload button inside #brokenBanner when damaged settings lack a panel Reload", async () => {
    const { calls } = setup(
      snapshot({
        settings_damaged: true,
        settings_error: "Commands are off: the section is damaged",
      })
    );
    await tick();
    const banner = document.getElementById("brokenBanner");
    const reloadBtn = document.getElementById("reloadSettingsBtn");
    expect(banner.hidden).toBe(false);
    expect(reloadBtn.hidden).toBe(false);
    expect(reloadBtn.textContent).toBe("Reload");
    reloadBtn.click();
    await tick();
    await tick();
    expect(calls.some((call) => call.command === "reload_settings")).toBe(true);
    expect(banner.hidden).toBe(true);
    expect(document.getElementById("statusMessageText").textContent).toBe("Reloaded settings.toml.");
  });

  it("shows the pairing form after Not now and focuses #pairingLink", async () => {
    const { calls } = setup(
      snapshot({ paired: false, show_full_disk_access_step: true })
    );
    await tick();
    document.getElementById("notNowFdaBtn").click();
    await tick();
    expect(calls.some((call) => call.command === "dismiss_full_disk_access_step")).toBe(
      true
    );
    expect(document.getElementById("pairView").hidden).toBe(false);
    expect(document.getElementById("fdaView").hidden).toBe(true);
    expect(document.activeElement.id).toBe("pairingLink");
  });

  it("dismisses #globalMessage via its close button", async () => {
    setup(snapshot({ notice: "Could not read folder." }));
    await tick();
    const toast = document.getElementById("globalMessage");
    const dismiss = document.getElementById("dismissGlobalErrorBtn");
    expect(toast.hidden).toBe(false);
    expect(document.getElementById("globalMessageText").textContent).toBe("Could not read folder.");
    expect(dismiss.getAttribute("aria-label")).toBe("Dismiss message");
    dismiss.click();
    expect(toast.hidden).toBe(true);
    expect(document.getElementById("globalMessageText").textContent).toBe("");
  });

  it("groups all 6 agents inside one <dl class='rows agentRows'> with unified OpenCode casing", async () => {
    const { app } = setup(snapshot());
    await tick();
    app.openDetail("agents");
    const lists = [...document.querySelectorAll("#detailBody dl.rows.agentRows")];
    // First <dl> holds all 6 local agents; second holds "Use my own setup".
    expect(lists).toHaveLength(2);
    const agentNames = [...lists[0].querySelectorAll("dt")].map((dt) => dt.textContent);
    expect(agentNames).toEqual(["Codex", "Claude", "Antigravity", "OpenCode", "Pi", "Grok Build"]);
    expect(document.getElementById("detailBody").textContent).not.toContain("opencode");
  });

  it("exits detailView and settingsView on Escape unless a dialog is open", async () => {
    const { app } = setup(snapshot());
    await tick();
    document.getElementById("tile-commands").click();
    expect(document.getElementById("detailView").hidden).toBe(false);

    // Escape does nothing when confirmDialog is open.
    const confirmDialog = document.getElementById("confirmDialog");
    confirmDialog.showModal();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.getElementById("detailView").hidden).toBe(false);
    confirmDialog.close();

    // Escape leaves detailView back to mainView and restores focus to its tile.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.getElementById("detailView").hidden).toBe(true);
    expect(document.getElementById("mainView").hidden).toBe(false);
    expect(document.activeElement.id).toBe("tile-commands");

    // Escape leaves settingsView back to mainView and restores focus to settingsBtn.
    app.openSettings();
    expect(document.getElementById("settingsView").hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(true);
    expect(document.getElementById("mainView").hidden).toBe(false);
    expect(document.activeElement.id).toBe("settingsBtn");
  });

  it("opens Settings with Cmd+, on macOS and Ctrl+, on Linux/Windows only when paired and no dialog is open", async () => {
    // macOS paired: Cmd+, opens Settings; Ctrl+, does not.
    const mac = setup(snapshot({ platform: "macos", is_macos: true, paired: true }));
    await tick();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(true);

    // Blocked while a modal dialog is open.
    const confirmDialog = document.getElementById("confirmDialog");
    confirmDialog.showModal();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(true);
    confirmDialog.close();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(false);
    mac.app.stop();

    // Linux paired: Ctrl+, opens Settings; Cmd+, does not.
    const linux = setup(snapshot({ platform: "linux", is_macos: false, paired: true }));
    await tick();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(false);
    linux.app.stop();

    // Unpaired: shortcut does not open Settings.
    const unpaired = setup(snapshot({ platform: "macos", is_macos: true, paired: false }));
    await tick();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    expect(document.getElementById("settingsView").hidden).toBe(true);
    unpaired.app.stop();
  });

  it("inserts <wbr> break opportunities after internal slashes in expanded activity paths", async () => {
    const now = Date.now();
    const fullPath = "/Users/cnie/GitHub/tinybots/packages/cloud/src/index.ts";
    const { app, setActivity } = setup(snapshot());
    await tick();
    setActivity([
      {
        call_id: "c_path",
        timestamp_ms: now,
        bot: "nauty",
        origin: "chat",
        tool: "fs_read",
        result: "ok",
        duration_ms: 8,
        error: null,
        count: 1,
        detail: { path: fullPath },
      },
    ]);
    await app.refresh();
    await tick();
    document.querySelector(".actMore").click();
    const mono = document.querySelector(".actMeta dd.actMono");
    expect(mono).toBeTruthy();
    expect(mono.textContent).toBe(fullPath);
    // 7 internal slashes after leading '/': Users/, cnie/, GitHub/, tinybots/, packages/, cloud/, src/
    expect(mono.querySelectorAll("wbr")).toHaveLength(7);
  });
});

describe("updates", () => {
  const view = (overrides) => ({
    status: "idle",
    current_version: "0.2.0",
    available_version: null,
    notes: null,
    message: null,
    error: null,
    progress: null,
    supported: true,
    manual: false,
    from_web: false,
    ...overrides,
  });

  async function startWith(update, state = snapshot()) {
    const current = { view: update };
    const context = setup(state);
    const original = context.invoke.getMockImplementation();
    context.invoke.mockImplementation(async (command, args) => {
      if (command === "get_update_state") return current.view;
      if (command === "dismiss_update") {
        current.view = { ...current.view, manual: false };
        return current.view;
      }
      return original(command, args);
    });
    await context.app.start();
    await tick();
    return { ...context, current };
  }

  const dialog = () => document.getElementById("updateDialog");

  it("keeps the answer of a menu bar check on screen until dismissed, every time", async () => {
    const upToDate = view({
      status: "up_to_date",
      manual: true,
      message: "tinybots 0.2.0 is up to date.",
    });
    const context = await startWith(upToDate, snapshot({ paired: false }));
    for (let round = 0; round < 2; round += 1) {
      context.current.view = upToDate;
      await context.app.refresh();
      expect(dialog().open).toBe(true);
      expect(dialog().textContent).toContain("tinybots 0.2.0 is up to date.");
      document.getElementById("updateOkBtn").click();
      await tick();
      expect(dialog().open).toBe(false);
    }
  });

  it("stays quiet after a background check", async () => {
    await startWith(view({ status: "up_to_date" }));
    expect(dialog().open).toBeFalsy();
  });

  it("says that an update was started from the web, without install buttons, and keeps Stop all bots reachable while waiting", async () => {
    const context = await startWith(
      view({ status: "waiting", available_version: "0.3.0", from_web: true }),
    );
    expect(dialog().open).toBe(true);
    expect(dialog().textContent).toContain("Started from the tinybots web app.");
    expect(dialog().textContent).toContain("Waiting for bot work to finish");
    expect(document.getElementById("updateInstallBtn").hidden).toBe(true);

    const stopBtn = document.getElementById("updateStopBtn");
    expect(stopBtn.hidden).toBe(false);
    expect(stopBtn.disabled).toBe(false);
    expect(stopBtn.textContent).toContain("Stop all bots");

    // Transitions away from waiting hide Stop all bots.
    context.current.view = view({
      status: "restarting",
      available_version: "0.3.0",
      from_web: true,
    });
    await context.app.refresh();
    expect(dialog().textContent).toContain("Restarting tinybots");
    expect(stopBtn.hidden).toBe(true);
  });

  it("wires the updateDialog Stop all bots button to stop during waiting state", async () => {
    const context = await startWith(
      view({ status: "waiting", available_version: "0.3.0", from_web: true }),
    );
    const stopBtn = document.getElementById("updateStopBtn");
    expect(stopBtn.hidden).toBe(false);
    stopBtn.click();
    await tick();
    await tick();
    expect(context.calls.some((call) => call.command === "stop")).toBe(true);
    expect(stopBtn.hidden).toBe(true);
  });
});

describe("the bot character", () => {
  it("shows the idle character, then the working bot with its pill and count", async () => {
    setup(snapshot());
    await tick();
    expect(document.querySelector("#actorFrame .botActor").dataset.mode).toBe("idle");
    expect(document.getElementById("actorPill").hidden).toBe(true);
    expect(document.getElementById("panel").dataset.bot).toBe("mint-deep");
    expect(document.getElementById("panel").dataset.surface).toBe("mint-contrast");

    for (const app of running.splice(0)) app.stop();
    const presence = [
      { id: "b1", name: "Sunny", avatar: "mint-deep", busy: true, idle_ms: 0 },
      { id: "b2", name: "Pip", avatar: "honey", busy: true, idle_ms: 0 },
    ];
    setup(snapshot(), [], { presence });
    await tick();
    expect(document.querySelector("#actorFrame .botActor").dataset.mode).toBe("working");
    expect(document.getElementById("actorPillText").textContent).toBe("Working · Sunny");
    expect(document.getElementById("actorPlus").textContent).toBe("+1");
    expect(document.getElementById("panel").dataset.bot).toBe("mint-deep");
    expect(document.getElementById("panel").dataset.surface).toBe("mint-contrast");
  });

  it.each([
    ["mint-deep", "mint-deep", "mint-contrast"],
    ["citron", "citron", "mint-deep"],
    ["obsidian", "obsidian", "mint"],
    ["apricot", "apricot", "mint"],
    ["honey", "honey", "mint"],
    ["blossom", "blossom", "mint"],
    ["unknown-bot", "obsidian", "mint"],
  ])("updates sidebar surface for working avatar %s", async (avatar, expectedBot, expectedSurface) => {
    setup(snapshot({ working_bots: ["Buddy"] }), [], {
      presence: [{ id: "b1", name: "Buddy", avatar, busy: true, idle_ms: 0 }],
    });
    await tick();
    const panel = document.getElementById("panel");
    expect(panel.dataset.tone).toBe("mint");
    expect(panel.dataset.bot).toBe(expectedBot);
    expect(panel.dataset.surface).toBe(expectedSurface);
    expect(document.querySelector("#actorFrame .botActor").dataset.bot).toBe(expectedBot);
  });
});

describe("the character off the mint pane", () => {
  const actor = () => document.querySelector("#actorFrame .botActor");
  const paused = () => document.getElementById("panelHero").dataset.actorPaused;

  it.each([
    ["pairing", { paired: false }, "idle", "false"],
    ["offline", { connected: false }, "working", "false"],
    ["paused", { paused: true }, "idle", "true"],
    ["an error", { key_status: "unavailable" }, "idle", "true"],
    ["broken settings", { settings_broken: true }, "idle", "true"],
  ])("stands in %s", async (_name, overrides, mode, still) => {
    setup(snapshot(overrides));
    await tick();
    expect(document.getElementById("panelHero").hidden).toBe(false);
    expect(actor().dataset.mode).toBe(mode);
    expect(actor().dataset.bot).toBe("mint-deep");
    expect(paused()).toBe(still);
    expect(document.getElementById("actorPill").hidden).toBe(true);
  });

  it("is working while the window starts up", () => {
    setup(snapshot());
    expect(document.getElementById("panelHeadline").textContent).toBe("Starting…");
    expect(actor().dataset.mode).toBe("working");
  });
});

describe("cross-OS rendered UI", () => {
  const macLeak = /\bMac\b|macOS|keychain|tinybot\.example\.com/i;

  function visibleText(root = document.body) {
    const chunks = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const text = node.textContent.trim();
        if (text) chunks.push(text);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.hidden) return;
      if (node.tagName === "DIALOG" && !node.open) return;
      for (const attr of ["placeholder", "aria-label"]) {
        const value = node.getAttribute(attr);
        if (value) chunks.push(value);
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(root);
    return chunks.join("\n");
  }

  it("uses platform-neutral static HTML before state loads so Linux and Windows never flash Mac", () => {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    expect(parsed.getElementById("panelBody").textContent).toBe("Getting this computer ready.");
    expect(parsed.getElementById("activityNote").textContent).toBe(
      "Kept on this computer and never uploaded."
    );
    expect(parsed.getElementById("pairTitle").textContent).toBe("Pair this computer");
    expect(parsed.getElementById("pairBtn").textContent).toBe("Pair this computer");
    expect(parsed.getElementById("pairingLink").getAttribute("placeholder")).toBe(
      "https://tinybots.example.com/#pair=XXXX-XXXX-XXXX"
    );
    expect(parsed.getElementById("hubAddress").getAttribute("placeholder")).toBe(
      "https://tinybots.example.com"
    );
    // Everything outside the hidden macOS-only Full Disk Access screen is Mac-free.
    parsed.getElementById("fdaView").remove();
    expect(parsed.body.textContent).not.toMatch(macLeak);
  });

  it.each([
    ["linux", "this computer", "This computer", "Secret Service"],
    ["windows", "this PC", "This PC", "Windows Credential Manager"],
  ])(
    "renders zero Mac, macOS, or Keychain strings across every view on %s",
    async (platform, noun, Noun, store) => {
      const base = {
        platform,
        is_macos: false,
        hostname: null,
        permissions: { accessibility: false, screen_recording: false, full_disk_access: false },
      };

      // 1. Pairing screen.
      const pairing = setup(snapshot({ ...base, paired: false }));
      await tick();
      expect(document.documentElement.classList.contains("mac")).toBe(false);
      expect(document.getElementById("pairView").hidden).toBe(false);
      expect(document.getElementById("fdaView").hidden).toBe(true);
      expect(document.getElementById("panelHeadline").textContent).toBe(`Connect ${noun}.`);
      expect(document.getElementById("pairTitle").textContent).toBe(`Pair ${noun}`);
      expect(document.getElementById("pairBtn").textContent).toBe(`Pair ${noun}`);
      expect(visibleText()).not.toMatch(macLeak);
      pairing.app.stop();

      // 2. Main view with activity reasons, key states, and all 4 detail views + settings.
      const now = Date.now();
      const activities = [
        {
          call_id: "c1",
          timestamp_ms: now,
          bot: "Nova",
          tool: "fs_read",
          result: "rejected_local",
          error: "Blocked by local rule.",
        },
        {
          call_id: "c2",
          timestamp_ms: now - 1000,
          bot: "Atlas",
          tool: "run_exec",
          result: "busy",
          error: null,
        },
        {
          call_id: "c3",
          timestamp_ms: now - 2000,
          bot: "Orbit",
          tool: "",
          result: "ok",
          error: null,
        },
      ];
      const ctx = setup(snapshot({ ...base }), activities);
      await tick();
      expect(document.getElementById("panelHeadline").textContent).toBe(`Bots can use ${noun}.`);
      expect(document.getElementById("activityNote").textContent).toBe(
        `Kept on ${noun} and never uploaded.`
      );
      expect(document.getElementById("activity").textContent).toContain(
        `not allowed by ${noun}'s settings`
      );
      expect(document.getElementById("activity").textContent).toContain(`${noun} was busy`);
      expect(document.getElementById("activity").textContent).toContain(`Used ${noun}`);
      expect(visibleText()).not.toMatch(macLeak);

      // Keystore unavailable & pending states.
      ctx.setState(snapshot({ ...base, key_status: "unavailable" }));
      await ctx.app.refresh();
      expect(document.getElementById("panelHeadline").textContent).toBe(
        `${Noun} can’t use its key.`
      );
      expect(document.getElementById("panelBody").textContent).toContain(store);
      expect(visibleText()).not.toMatch(macLeak);

      ctx.setState(snapshot({ ...base, key_status: "pending" }));
      await ctx.app.refresh();
      expect(document.getElementById("panelBody").textContent).toContain(store);
      expect(visibleText()).not.toMatch(macLeak);

      // Restore online and visit every detail view.
      ctx.setState(
        snapshot({
          ...base,
          settings: settings({ screen: { enabled: true } }),
          screen: {
            state: "needs_permission",
            reason: "Screen control is unavailable in this session.",
            driver_problem: null,
          },
          codex_found: true,
          claude_found: false,
        })
      );
      await ctx.app.refresh();

      for (const view of ["screen", "files", "commands", "agents"]) {
        ctx.app.openDetail(view);
        await tick();
        const text = visibleText();
        expect(text, `leaked Mac copy in ${platform} ${view} detail`).not.toMatch(macLeak);
        if (view === "screen") {
          expect(text).toContain(`anything on ${noun} that you can`);
        }
        if (view === "agents") {
          expect(text).toContain(`Found on ${noun}`);
          expect(text).toContain(`Not found on ${noun}`);
          expect(text).toContain(`local coding CLIs on ${noun}`);
        }
      }

      // Settings view + unpair dialog + stop/resume status toasts.
      ctx.setState(snapshot({ ...base }));
      await ctx.app.refresh();
      ctx.app.openSettings();
      await tick();
      expect(document.getElementById("settingsComputer").textContent).toBe(Noun);
      expect(document.getElementById("settingsNote").textContent).toContain(
        `stops tinybots on ${noun}`
      );
      expect(visibleText()).not.toMatch(macLeak);

      // Stop and Resume toasts.
      document.querySelector('[data-action="stop"]').click();
      await tick();
      await tick();
      expect(document.getElementById("statusMessageText").textContent).toContain(
        `paused on ${noun}`
      );
      expect(visibleText()).not.toMatch(macLeak);

      document.querySelector('[data-action="resume"]').click();
      await tick();
      await tick();
      expect(document.getElementById("statusMessageText").textContent).toContain(
        `Resumed. ${Noun} can accept calls again.`
      );
      expect(visibleText()).not.toMatch(macLeak);

      // Unpair dialog + status message.
      document.getElementById("unpairBtn").click();
      await tick();
      expect(document.getElementById("confirmTitle").textContent).toBe(`Unpair ${noun}?`);
      expect(document.getElementById("confirmMessage").textContent).toContain(
        `stops tinybots on ${noun}`
      );
      expect(visibleText()).not.toMatch(macLeak);

      document.getElementById("confirmOkBtn").click();
      await tick();
      await tick();
      expect(document.getElementById("statusMessageText").textContent).toContain(
        `${Noun} is unpaired.`
      );
      expect(visibleText()).not.toMatch(macLeak);
    }
  );
});
