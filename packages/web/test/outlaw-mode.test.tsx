import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OUTLAW_MODE_LABEL, OUTLAW_MODE_TEXT, type ApiApproval } from "@tinybots/protocol";
import App from "../src/App";
import { finalLabel } from "../src/components/ApprovalCard";
import { Stamp, StateMascot } from "../src/components/BotBits";
import { OutlawAvatar, OutlawLabel } from "../src/components/OutlawAura";
import { createAppStore, type AppStore } from "../src/lib/store";
import { avatarForTheme, BOT_THEMES } from "../src/lib/theme";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

describe("OutlawAura and OutlawLabel", () => {
  it("renders children untouched when outlaw is false", () => {
    const { container } = render(
      <OutlawAvatar outlaw={false}>
        <img alt="Bot face" src="/x.png" />
      </OutlawAvatar>,
    );
    expect(container.querySelector(".outlawAura")).toBeNull();
    expect(screen.getByAltText("Bot face")).toBeTruthy();
  });

  it("renders only a soft aura and the accessible label when outlaw is true — never a pasted cap", () => {
    const { container } = render(
      <OutlawAvatar outlaw>
        <img alt="Bot face" src="/x.png" />
      </OutlawAvatar>,
    );
    const aura = container.querySelector(".outlawAura");
    expect(aura).not.toBeNull();
    expect(aura?.getAttribute("role")).toBe("img");
    expect(aura?.getAttribute("aria-label")).toBe(OUTLAW_MODE_LABEL);
    expect(aura?.getAttribute("title")).toBe(OUTLAW_MODE_LABEL);
    expect(container.querySelector(".outlawAuraGlow")).not.toBeNull();
    // The old generic overlay (art pasted over any avatar) is gone for good.
    expect(container.querySelector(".outlawCap, .outlawCapImg, .outlawAuraRing")).toBeNull();
    expect(container.querySelector("svg, .outlawPill")).toBeNull();
  });

  it("ships a generated Outlaw character variant for every plush theme and retires the generic cap", () => {
    expect(BOT_THEMES).toHaveLength(6);
    for (const theme of BOT_THEMES) {
      const file = theme.avatar.replace("/assets/avatars/", "");
      expect(theme.outlawAvatar).toBe(`/assets/outlaw/${file}`);
      expect(existsSync(resolve(import.meta.dirname, "../public", theme.outlawAvatar.slice(1)))).toBe(
        true,
      );
      expect(avatarForTheme(theme.id, true)).toBe(theme.outlawAvatar);
      expect(avatarForTheme(theme.id)).toBe(theme.avatar);
    }
    expect(avatarForTheme("mint-deep", true)).toBe("/assets/outlaw/emerald-green.webp");
    expect(avatarForTheme(undefined, true)).toBe("/assets/outlaw/obsidian-black.webp");
    expect(existsSync(resolve(import.meta.dirname, "../public/assets/outlaw/cap.webp"))).toBe(false);
    expect(existsSync(resolve(import.meta.dirname, "../public/assets/outlaw/cap@2x.webp"))).toBe(false);
  });

  it("renders OutlawLabel as plain text with the expected tooltip", () => {
    render(<OutlawLabel />);
    const label = screen.getByText(OUTLAW_MODE_TEXT);
    expect(label.classList.contains("outlawLabel")).toBe(true);
    expect(label.classList.contains("outlawPill")).toBe(false);
    expect(label.getAttribute("title")).toBe(OUTLAW_MODE_LABEL);
  });

  it("swaps portraits to the generated Outlaw art and the animated mascot to its fitted still, then restores both", () => {
    const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
    stores.push(store);
    const bot = store.getState().bots[0]!;
    const original = avatarForTheme(bot.theme);
    const outlawArt = avatarForTheme(bot.theme, true);
    const avatars = (outlawMode: boolean) => (
      <>
        <Stamp bot={{ ...bot, outlawMode }} />
        <StateMascot bot={{ ...bot, outlawMode }} state="working" />
      </>
    );
    const { container, rerender } = render(avatars(true));
    expect(container.querySelector(".stamp img")?.getAttribute("src")).toBe(outlawArt);
    expect(container.querySelectorAll(".outlawAura").length).toBeGreaterThan(0);
    const portrait = container.querySelector("img.outlawActorPortrait.botActorHost");
    expect(portrait?.getAttribute("src")).toBe(outlawArt);
    expect(container.querySelector(".botActor")).toBeNull();
    expect(container.querySelector(".outlawCap")).toBeNull();

    rerender(avatars(false));
    expect(container.querySelector(".stamp img")?.getAttribute("src")).toBe(original);
    expect(container.querySelector(".outlawAura")).toBeNull();
    expect(container.querySelector(".outlawActorPortrait")).toBeNull();
    expect(container.querySelector(".botActor")).not.toBeNull();
  });

  it("stops every Outlaw animation under prefers-reduced-motion", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../src/styles/outlaw.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const animated = [...css.matchAll(/([^{}]+)\{[^{}]*animation: outlaw-[^{}]*\}/g)].map(
      (match) => match[1]!.trim(),
    );
    const still = css
      .split("@media (prefers-reduced-motion: reduce)")[1]!
      .split("animation: none")[0]!
      .split(/[{},]/)
      .map((selector) => selector.trim());
    expect(animated).toEqual(expect.arrayContaining([".outlawAuraGlow", ".outlawActorPortrait"]));
    expect(animated.filter((selector) => !still.includes(selector))).toEqual([]);
  });
});

describe("ApprovalCard Outlaw audit label", () => {
  it("labels auto-approved step and connector records clearly", () => {
    const base: ApiApproval = {
      id: "apr_1",
      runId: "run_1",
      botId: "bot_1",
      sessionId: "sess_1",
      connectorId: "conn_1",
      connectorName: "Mail",
      connectorHost: "mail.example.test",
      toolName: "send_email",
      arguments: {},
      argsSummary: "Send mail",
      status: "approved",
      decision: "allow_once",
      createdAt: 1,
      expiresAt: 2,
      resolvedAt: 1,
      autoApprovedByOutlawMode: true,
    };
    expect(finalLabel(base, false)).toBe("Auto-approved by Outlaw mode");
    expect(finalLabel({ ...base, kind: "step" }, false)).toBe("Auto-approved by Outlaw mode");
  });
});

describe("Outlaw mode UI in settings, header, and bot card", () => {
  it("requires confirmation to enable, shows cap, aura and plain-text cue while on, and disables immediately", async () => {
    const user = userEvent.setup();
    const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
    stores.push(store);

    render(<App store={store} />);
    const bot = store.getState().bots[0]!;

    // Initially off: no Outlaw cue, aura or generated Outlaw portrait anywhere
    expect(screen.queryByText(OUTLAW_MODE_TEXT)).toBeNull();
    expect(document.querySelectorAll(".outlawAura").length).toBe(0);
    expect(document.querySelectorAll(".outlawActorPortrait").length).toBe(0);

    // Open Bots -> bot -> Access settings page
    store.expandBotsBot(bot.id, "access");
    const toggle = await screen.findByRole("switch", { name: "Outlaw mode" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByText(
        /This bot can do anything without asking you: pay, send, delete, change accounts, and use your computers/i,
      ),
    ).toBeTruthy();

    // Clicking ON opens confirmation dialog instead of flipping immediately
    await user.click(toggle);
    const dialog = await screen.findByRole("dialog", { name: /Turn on Outlaw mode/i });
    expect(dialog.textContent).toContain("ask_owner_first");
    expect(dialog.textContent).toContain("Connector ask tools");
    expect(dialog.textContent).toContain("request_secret");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // Confirm enables Outlaw mode
    await user.click(screen.getByRole("button", { name: "Turn on Outlaw mode" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Turn on Outlaw mode/i })).toBeNull();
      expect(screen.getByRole("switch", { name: "Outlaw mode" }).getAttribute("aria-checked")).toBe(
        "true",
      );
    });

    // Generated Outlaw portraits, our soft aura and the plain-text cue appear immediately
    expect(screen.getAllByText(OUTLAW_MODE_TEXT).length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".outlawAura").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".outlawActorPortrait").length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".outlawCap, .outlawPill").length).toBe(0);
    // The bot card's stamp swaps to the generated variant and its own aria-label says Outlaw too.
    const botCard = document.querySelector(`.botCard .botInfo[aria-label^="${bot.name}"]`);
    expect(botCard?.querySelector(".stamp img")?.getAttribute("src")).toBe(
      avatarForTheme(bot.theme, true),
    );
    expect(botCard?.getAttribute("aria-label")).toContain(OUTLAW_MODE_LABEL);

    // Turning OFF happens immediately with no confirmation modal
    await user.click(screen.getByRole("switch", { name: "Outlaw mode" }));
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Outlaw mode" }).getAttribute("aria-checked")).toBe(
        "false",
      );
    });
    expect(screen.queryByRole("dialog", { name: /Turn on Outlaw mode/i })).toBeNull();
    expect(screen.queryByText(OUTLAW_MODE_TEXT)).toBeNull();
    expect(document.querySelectorAll(".outlawAura").length).toBe(0);
    expect(document.querySelectorAll(".outlawActorPortrait").length).toBe(0);
    expect(document.querySelectorAll(".outlawCap").length).toBe(0);
  });
});
