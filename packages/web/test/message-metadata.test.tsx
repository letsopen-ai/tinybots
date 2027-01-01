import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageMetadata } from "../src/components/MessageMetadata";
import {
  formatToolUse,
  hasMessageMetadata,
  messageMetaSummary,
  toolBudgetHint,
} from "../src/lib/message-meta";

const memoryUse = { runId: "run_1", used: 80, total: 1000 };

describe("message metadata helpers", () => {
  it("hides the budget denominator by default and only hints when nearly spent", () => {
    expect(formatToolUse({ used: 2, limit: 5 })).toBe("Tool calls: 2/5");
    expect(formatToolUse({ used: 3 })).toBe("Tool calls: 3");

    expect(toolBudgetHint({ used: 0, limit: 5 })).toBeNull();
    expect(toolBudgetHint({ used: 1, limit: 5 })).toBeNull();
    expect(toolBudgetHint({ used: 3, limit: 5 })).toBeNull();
    expect(toolBudgetHint({ used: 3 })).toBeNull();
    expect(toolBudgetHint({ used: 4, limit: 5 })).toBe("1 tool call left");
    expect(toolBudgetHint({ used: 5, limit: 5 })).toBe("tool budget used up");
    expect(toolBudgetHint({ used: 6, limit: 5 })).toBe("tool budget used up");
  });

  it("builds count-only summaries with hints instead of /limit", () => {
    expect(messageMetaSummary({ used: 2, limit: 5 })).toBe("2 tools");
    expect(messageMetaSummary({ used: 1, limit: 5 })).toBe("1 tool");
    expect(messageMetaSummary({ used: 4, limit: 5 })).toBe("4 tools · 1 tool call left");
    expect(messageMetaSummary({ used: 5, limit: 5 })).toBe("5 tools · tool budget used up");
    expect(messageMetaSummary({ used: 3 })).toBe("3 tools");
    expect(messageMetaSummary(undefined, memoryUse)).toBe("80/1000 memories");
    expect(messageMetaSummary({ used: 2, limit: 5 }, memoryUse)).toBe(
      "2 tools · 80/1000 memories",
    );
    expect(messageMetaSummary()).toBeNull();
  });

  it("keeps the old visibility rule for empty and uncapped tool use", () => {
    expect(hasMessageMetadata()).toBe(false);
    expect(hasMessageMetadata({ used: 0 })).toBe(false);
    expect(hasMessageMetadata({ used: 0, limit: 5 })).toBe(true);
    expect(hasMessageMetadata({ used: 1 })).toBe(true);
    expect(hasMessageMetadata(undefined, memoryUse)).toBe(true);
  });
});

describe("MessageMetadata", () => {
  it("collapses details behind an accessible, keyboard-friendly toggle", async () => {
    const user = userEvent.setup();
    render(<MessageMetadata toolUse={{ used: 2, limit: 5 }} memoryUse={memoryUse} />);
    const toggle = screen.getByRole("button", { name: "2 tools · 80/1000 memories" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Tool calls: 2/5")).toBeNull();
    expect(screen.queryByText("Used 80 of 1000 memories")).toBeNull();
    // The budget denominator is not spelled out at rest.
    expect(toggle.textContent).not.toContain("/5");
    expect(toggle.textContent).not.toContain("Tool calls");

    // Keyboard: focus + Enter expands, and the panel is labelled by aria-controls.
    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel).toBeTruthy();
    expect(within(panel!).getByText("Tool calls: 2/5")).toBeTruthy();
    expect(within(panel!).getByText("Used 80 of 1000 memories")).toBeTruthy();

    // Enter collapses again.
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Tool calls: 2/5")).toBeNull();
    expect(screen.queryByText("Used 80 of 1000 memories")).toBeNull();

    // Pointer click works too, and Space toggles as a native button.
    await user.click(toggle);
    await screen.findByText("Tool calls: 2/5");
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Tool calls: 2/5")).toBeNull();
  });

  it("shows a restrained budget hint in the summary when the budget is nearly or fully used", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<MessageMetadata toolUse={{ used: 4, limit: 5 }} />);
    const nearly = screen.getByRole("button", { name: "4 tools · 1 tool call left" });
    expect(nearly.textContent).not.toContain("/5");
    await user.click(nearly);
    expect(screen.getByText("Tool calls: 4/5")).toBeTruthy();

    rerender(<MessageMetadata toolUse={{ used: 5, limit: 5 }} />);
    // The expanded state survives in the same message while its figures update.
    expect(screen.getByText("Tool calls: 5/5")).toBeTruthy();
    expect(screen.getByRole("button", { name: "5 tools · tool budget used up" })).toBeTruthy();

    rerender(<MessageMetadata toolUse={{ used: 3 }} />);
    expect(screen.getByText("Tool calls: 3")).toBeTruthy();
    expect(screen.getByRole("button", { name: "3 tools" })).toBeTruthy();
  });

  it("renders nothing when there is no metadata to fold", () => {
    const { container } = render(<MessageMetadata toolUse={{ used: 0 }} />);
    expect(container.firstChild).toBeNull();
  });
});
