import { afterEach, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OUTLAW_MODE_LABEL, OUTLAW_MODE_PILL, type ApiApproval } from "@tinybots/protocol";
import App from "../src/App";
import { finalLabel } from "../src/components/ApprovalCard";
import { OutlawAvatar, OutlawPill } from "../src/components/OutlawAura";
import { createAppStore, type AppStore } from "../src/lib/store";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

describe("OutlawAura and OutlawPill", () => {
  it("renders children untouched when outlaw is false", () => {
    const { container } = render(
      <OutlawAvatar outlaw={false}>
        <img alt="Bot face" src="/x.png" />
      </OutlawAvatar>,
    );
    expect(container.querySelector(".outlawAura")).toBeNull();
    expect(screen.getByAltText("Bot face")).toBeTruthy();
  });

  it("renders animated aura ring, glow, spark, and accessible label when outlaw is true", () => {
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
    expect(container.querySelector(".outlawAuraRing")).not.toBeNull();
    expect(container.querySelector(".outlawAuraGlow")).not.toBeNull();
    expect(container.querySelector(".outlawAuraSpark")).not.toBeNull();
  });

  it("renders OutlawPill with expected text and tooltip", () => {
    render(<OutlawPill />);
    const pill = screen.getByText(OUTLAW_MODE_PILL).closest(".outlawPill");
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute("title")).toBe(OUTLAW_MODE_LABEL);
    expect(pill?.getAttribute("aria-label")).toBe(OUTLAW_MODE_LABEL);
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
  it("requires confirmation to enable, shows pill & aura while on, and disables immediately", async () => {
    const user = userEvent.setup();
    const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
    stores.push(store);

    render(<App store={store} />);
    const bot = store.getState().bots[0]!;

    // Initially off: no Outlaw pill anywhere
    expect(screen.queryByText(OUTLAW_MODE_PILL)).toBeNull();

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

    // Aura and Outlaw pill appear immediately
    expect(screen.getAllByText(OUTLAW_MODE_PILL).length).toBeGreaterThan(0);
    expect(document.querySelectorAll(".outlawAura").length).toBeGreaterThan(0);

    // Turning OFF happens immediately with no confirmation modal
    await user.click(screen.getByRole("switch", { name: "Outlaw mode" }));
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Outlaw mode" }).getAttribute("aria-checked")).toBe(
        "false",
      );
    });
    expect(screen.queryByRole("dialog", { name: /Turn on Outlaw mode/i })).toBeNull();
    expect(screen.queryByText(OUTLAW_MODE_PILL)).toBeNull();
    expect(document.querySelectorAll(".outlawAura").length).toBe(0);
  });
});
