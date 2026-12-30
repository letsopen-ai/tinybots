import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  BOT_ANIM_MANIFEST,
  BOT_IDS,
  BOT_MODES,
  buildBotActor,
} from "../../../crates/tinybots-node/ui/bot-actor.js";
import { HOLD_MS, IDLE_SCENE, actorScene } from "../../../crates/tinybots-node/ui/state.js";

const root = path.resolve(process.cwd(), "../..");
const ui = path.join(root, "crates/tinybots-node/ui");
const webBots = path.join(root, "packages/web/public/assets/bots");

const bot = (id, extra = {}) => ({ id, name: id, avatar: "mint-deep", busy: true, idle_ms: 0, ...extra });

describe("character manifest", () => {
  it("has all five animated states and static posters for every bot, identical in web and desktop", () => {
    expect(Object.keys(BOT_ANIM_MANIFEST).sort()).toEqual([...BOT_IDS].sort());
    expect(BOT_MODES).toEqual(["idle", "working", "searching", "waiting", "done"]);
    for (const id of BOT_IDS) {
      const pack = BOT_ANIM_MANIFEST[id];
      const files = BOT_MODES.flatMap((mode) => [pack[mode].animWebp, pack[mode].staticWebp]);
      expect(files).toHaveLength(10);
      for (const file of files) {
        const desktop = fs.readFileSync(path.join(ui, "assets/bots", id, file));
        expect(desktop.subarray(8, 12).toString("latin1"), `${id}/${file}`).toBe("WEBP");
        expect(desktop.equals(fs.readFileSync(path.join(webBots, id, file))), `${id}/${file}`).toBe(true);
      }
    }
  });

  it("wires all five states with reduced-motion and paused static fallbacks", () => {
    for (const mode of BOT_MODES) {
      const actor = buildBotActor(document, { botId: "mint-deep", mode });
      expect(actor.dataset.bot).toBe("mint-deep");
      expect(actor.dataset.mode).toBe(mode);
      expect(actor.style.getPropertyValue("--ba-sole")).toBe("89.84%");
      expect(actor.querySelector("source").getAttribute("srcset")).toBe(
        `assets/bots/mint-deep/${mode}-static.webp`,
      );
      expect(actor.querySelector("picture img").getAttribute("src")).toBe(
        `assets/bots/mint-deep/${mode}.webp`,
      );
      expect(actor.querySelector("img.baStill").getAttribute("src")).toBe(
        `assets/bots/mint-deep/${mode}-static.webp`,
      );
    }
    expect(buildBotActor(document, { botId: "something-new" }).dataset.bot).toBe("obsidian");
    expect(buildBotActor(document, { botId: "mint-deep", mode: "unknown" }).dataset.mode).toBe("idle");
  });

  it("starts every bot at its own point in the cycle", () => {
    const delays = BOT_IDS.map((botId) =>
      buildBotActor(document, { botId }).style.getPropertyValue("--ba-delay"),
    );
    expect(new Set(delays).size).toBe(BOT_IDS.length);
  });

  it("keeps the character styles solid and never lifts it off the floor", () => {
    const css = fs.readFileSync(path.join(ui, "bot-actor.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/gradient|color-mix|backdrop-filter|translate/);
    expect(css).toContain("prefers-reduced-motion: reduce");
  });

  it("blends the sidebar mascot directly onto solid panel blocks with no box frame", () => {
    const css = fs.readFileSync(path.join(ui, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const frameBlock = css.match(/\.actorFrame\s*\{[^}]*\}/);
    expect(frameBlock).toBeTruthy();
    expect(frameBlock[0]).toMatch(/background:\s*transparent/);
    expect(frameBlock[0]).not.toMatch(/border-radius|var\(--paper\)|border:/);
    expect(css).not.toMatch(/\.actorFrame:has/);
    expect(css).not.toMatch(/gradient\(/);
    for (const surface of ["mint-contrast", "mint-deep", "apricot-deep", "honey-deep", "neutral-lift"]) {
      expect(css).toContain(`[data-surface="${surface}"]`);
    }
  });
});

describe("who stands in the window", () => {
  it("holds a finished bot, then goes back to idle", () => {
    const working = actorScene(IDLE_SCENE, [bot("a")], 1000);
    expect(working).toMatchObject({ mode: "working", botId: "a", extra: 0 });
    expect(actorScene(working, [bot("a", { busy: false, idle_ms: HOLD_MS - 1 })], 5000).botId).toBe("a");
    expect(actorScene(working, [bot("a", { busy: false, idle_ms: HOLD_MS })], 5001)).toEqual(IDLE_SCENE);
  });

  it("gives the centre to the newest bot only after the cooldown, and counts the others", () => {
    const first = actorScene(IDLE_SCENE, [bot("a")], 1000);
    const early = actorScene(first, [bot("b"), bot("a")], 2000);
    expect(early).toMatchObject({ botId: "a", extra: 1 });
    expect(actorScene(early, [bot("b"), bot("a")], 3000)).toMatchObject({ botId: "b", extra: 1 });
    // A bot that is gone is replaced at once.
    expect(actorScene(first, [bot("b")], 1100).botId).toBe("b");
  });
});
