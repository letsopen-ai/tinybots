import { afterEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiMessage } from "@tinybots/protocol";
import App from "../src/App";
import { MessageMetadata } from "../src/components/MessageMetadata";
import { createAppStore, type AppStore } from "../src/lib/store";
import { hasMessageMetadata, messageMetaSummary } from "../src/lib/message-meta";
import {
  activeUseDetail,
  durationUseDetail,
  formatDuration,
  formatTokenCount,
  tokenUseDetail,
} from "../src/lib/message-usage";
import { FakeLiveServer, serverWithBot } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

const memoryUse = { runId: "run_1", used: 80, total: 1000 };
const fullUsage = {
  inputTokens: 900,
  outputTokens: 300,
  cachedTokens: 200,
  totalTokens: 1400,
  durationMs: 72_000,
  activeMs: 4_200,
};

describe("message usage formatting", () => {
  it("formats token counts with compact, human units", () => {
    expect(formatTokenCount(0)).toBeNull();
    expect(formatTokenCount(-3)).toBeNull();
    expect(formatTokenCount(Number.NaN)).toBeNull();
    expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatTokenCount(0.4)).toBeNull();
    expect(formatTokenCount(1)).toBe("1");
    expect(formatTokenCount(845)).toBe("845");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(1200)).toBe("1.2k");
    expect(formatTokenCount(1234)).toBe("1.2k");
    expect(formatTokenCount(12_345)).toBe("12.3k");
    expect(formatTokenCount(999_500)).toBe("999.5k");
    // Rounding up to the next unit never prints 1000k or 1000M.
    expect(formatTokenCount(999_950)).toBe("1M");
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(1_200_000)).toBe("1.2M");
    expect(formatTokenCount(12_500_000)).toBe("12.5M");
    expect(formatTokenCount(1_000_000_000)).toBe("1B");
    expect(formatTokenCount(999_999_999)).toBe("1B");
  });

  it("formats durations without fake precision, including past a minute", () => {
    expect(formatDuration(undefined)).toBeNull();
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(0)).toBeNull();
    expect(formatDuration(-20)).toBeNull();
    expect(formatDuration(Number.NaN)).toBeNull();
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatDuration(1)).toBe("<1s");
    expect(formatDuration(999)).toBe("<1s");
    expect(formatDuration(1000)).toBe("1s");
    expect(formatDuration(4300)).toBe("4s");
    expect(formatDuration(59_000)).toBe("59s");
    expect(formatDuration(59_600)).toBe("1m");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(72_000)).toBe("1m 12s");
    expect(formatDuration(119_500)).toBe("2m");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(3_660_000)).toBe("1h 1m");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
    expect(formatDuration(86_400_000)).toBe("24h");
  });

  it("summarises tools, tokens, duration and memories in a quiet count-only row", () => {
    expect(messageMetaSummary(undefined, undefined, fullUsage)).toBe(
      "1.4k tokens · 1m 12s",
    );
    expect(messageMetaSummary({ used: 2, limit: 5 }, undefined, fullUsage)).toBe(
      "2 tools · 1.4k tokens · 1m 12s",
    );
    expect(messageMetaSummary({ used: 2, limit: 5 }, memoryUse, fullUsage)).toBe(
      "2 tools · 1.4k tokens · 1m 12s · 80/1000 memories",
    );
    expect(messageMetaSummary(undefined, undefined, { totalTokens: 1 })).toBe("1 token");
    expect(
      messageMetaSummary(undefined, undefined, {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        durationMs: 4200,
      }),
    ).toBe("4s");
    expect(messageMetaSummary(undefined, undefined, { durationMs: 4200 })).toBe("4s");
    expect(messageMetaSummary(undefined, undefined, { inputTokens: 900, outputTokens: 300 })).toBe(
      "1.2k tokens",
    );
  });

  it("never shows zero or missing tokens, and hides itself when nothing was reported", () => {
    const zeroTokens = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
    expect(hasMessageMetadata(undefined, undefined, zeroTokens)).toBe(false);
    expect(messageMetaSummary(undefined, undefined, zeroTokens)).toBeNull();
    expect(tokenUseDetail(zeroTokens)).toBeNull();

    const zeroWithTime = { ...zeroTokens, durationMs: 4000 };
    expect(hasMessageMetadata(undefined, undefined, zeroWithTime)).toBe(true);
    expect(messageMetaSummary(undefined, undefined, zeroWithTime)).toBe("4s");
    expect(messageMetaSummary(undefined, undefined, zeroWithTime)).not.toContain("token");
    expect(tokenUseDetail(zeroWithTime)).toBeNull();

    // A zero or missing duration is not shown either; zero-token zero-time data is empty.
    expect(messageMetaSummary(undefined, undefined, { ...zeroWithTime, durationMs: 0 })).toBeNull();
    expect(hasMessageMetadata(undefined, undefined, { ...zeroWithTime, durationMs: 0 })).toBe(false);
    expect(hasMessageMetadata({ used: 0 }, undefined, {})).toBe(false);
  });

  it("builds expanded token and duration rows, with active time only when it differs", () => {
    expect(tokenUseDetail(fullUsage)).toBe(
      "Tokens: 1.4k (900 input · 300 output · 200 cached)",
    );
    // A zero cached count is left out instead of printed as a useless figure.
    expect(tokenUseDetail({ inputTokens: 900, outputTokens: 300, cachedTokens: 0 })).toBe(
      "Tokens: 1.2k (900 input · 300 output)",
    );
    // With only a total reported, show just the total.
    expect(tokenUseDetail({ totalTokens: 2500 })).toBe("Tokens: 2.5k");
    expect(tokenUseDetail({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 })).toBeNull();

    expect(durationUseDetail({ durationMs: 72_000 })).toBe("Duration: 1m 12s");
    expect(durationUseDetail({ durationMs: 0 })).toBeNull();
    expect(durationUseDetail(undefined)).toBeNull();

    // 3.8s rounds to the same "4s" as the wall clock, so no second row is needed.
    expect(activeUseDetail({ durationMs: 4200, activeMs: 3800 })).toBeNull();
    expect(activeUseDetail({ durationMs: 4200, activeMs: 4100 })).toBeNull();
    // A run paused or waiting on approval reads differently and gets its own row.
    expect(activeUseDetail({ durationMs: 72_000, activeMs: 4200 })).toBe("Active time: 4s");
    expect(activeUseDetail({ durationMs: 5000, activeMs: 0 })).toBe("Active time: <1s");
    // Active time can never exceed the wall clock, and needs a wall clock to compare to.
    expect(activeUseDetail({ durationMs: 4000, activeMs: 9000 })).toBeNull();
    expect(activeUseDetail({ activeMs: 1000 })).toBeNull();
  });
});

describe("MessageMetadata with usage", () => {
  it("folds tokens and duration into the summary and shows the breakdown on expand", async () => {
    const user = userEvent.setup();
    render(
      <MessageMetadata
        toolUse={{ used: 2, limit: 5 }}
        memoryUse={memoryUse}
        usage={fullUsage}
      />,
    );
    const toggle = screen.getByRole("button", {
      name: "2 tools · 1.4k tokens · 1m 12s · 80/1000 memories",
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Duration: 1m 12s")).toBeNull();

    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(panel).toBeTruthy();
    expect(within(panel!).getByText("Tool calls: 2/5")).toBeTruthy();
    expect(within(panel!).getByText("Tokens: 1.4k (900 input · 300 output · 200 cached)")).toBeTruthy();
    expect(within(panel!).getByText("Duration: 1m 12s")).toBeTruthy();
    expect(within(panel!).getByText("Active time: 4s")).toBeTruthy();
    expect(within(panel!).getByText("Used 80 of 1000 memories")).toBeTruthy();

    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Duration: 1m 12s")).toBeNull();
  });

  it("shows only a duration when the provider reported no tokens", async () => {
    const user = userEvent.setup();
    render(
      <MessageMetadata
        usage={{ inputTokens: 0, outputTokens: 0, cachedTokens: 0, durationMs: 4200 }}
      />,
    );
    const toggle = screen.getByRole("button", { name: "4s" });
    expect(toggle.textContent).not.toContain("token");
    await user.click(toggle);
    expect(screen.getByText("Duration: 4s")).toBeTruthy();
    expect(screen.queryByText(/Tokens:/)).toBeNull();
    expect(screen.queryByText(/Active time:/)).toBeNull();
  });

  it("keeps the old summary when an older server sends no usage field", () => {
    const { container } = render(<MessageMetadata toolUse={{ used: 3 }} />);
    expect(screen.getByRole("button", { name: "3 tools" })).toBeTruthy();
    expect(container.textContent).not.toContain("tokens");
    const empty = render(<MessageMetadata usage={{ inputTokens: 0, outputTokens: 0 }} />);
    expect(empty.container.textContent).toBe("");
  });
});

describe("message usage in the live app", () => {
  it("shows history usage and adds it to a reply when run.finished arrives live", async () => {
    const { server } = serverWithBot();
    const assistant: ApiMessage = {
      id: "a1",
      sessionId: "sess_1",
      role: "assistant",
      text: "Booked it for tomorrow.",
      createdAt: Date.now() - 5000,
      runId: "run_9",
    };
    server.messages.set("sess_1", [
      { id: "u1", sessionId: "sess_1", role: "user", text: "Book my flight", createdAt: Date.now() - 6000 },
      assistant,
    ]);
    const store = createAppStore({ transport: server, storage: memoryStorage() });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("Booked it for tomorrow.");
    const entry = screen.getByText("Booked it for tomorrow.").closest(".entry") as HTMLElement;
    // History came without usage: nothing is invented or shown.
    expect(within(entry).queryByRole("button", { name: /tokens|s$/ })).toBeNull();

    // The live finish event carries the same trusted usage the stored read does.
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_9",
      status: "done",
      text: "Booked it for tomorrow.",
      message: {
        ...assistant,
        usage: { inputTokens: 1200, outputTokens: 300, cachedTokens: 100, durationMs: 4200, activeMs: 4200 },
      },
    });
    const toggle = await within(entry).findByRole("button", {
      name: "1.6k tokens · 4s",
    });
    await userEvent.setup().click(toggle);
    expect(within(entry).getByText("Tokens: 1.6k (1.2k input · 300 output · 100 cached)")).toBeTruthy();
    expect(within(entry).getByText("Duration: 4s")).toBeTruthy();
    expect(within(entry).queryByText(/Active time:/)).toBeNull();
  });

  it("maps usage from history messages without losing the rest of the message", async () => {
    const { server } = serverWithBot();
    server.messages.set("sess_1", [
      {
        id: "a2",
        sessionId: "sess_1",
        role: "assistant",
        text: "History reply",
        createdAt: Date.now() - 4000,
        runId: "run_hist",
        toolUse: { used: 1 },
        usage: { inputTokens: 900, outputTokens: 300, cachedTokens: 200, totalTokens: 1400, durationMs: 72_000, activeMs: 4200 },
      },
    ]);
    const store = createAppStore({ transport: server, storage: memoryStorage() });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("History reply");
    const entry = screen.getByText("History reply").closest(".entry") as HTMLElement;
    const toggle = within(entry).getByRole("button", {
      name: "1 tool · 1.4k tokens · 1m 12s",
    });
    await userEvent.setup().click(toggle);
    expect(within(entry).getByText("Active time: 4s")).toBeTruthy();
    expect(within(entry).getByText("Tool calls: 1")).toBeTruthy();
  });
});
