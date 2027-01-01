import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { formatFullTimestamp, formatMessageTime } from "../src/lib/message-time";
import { MessageTimestamp } from "../src/components/MessageTimestamp";

afterEach(() => {
  vi.useRealTimers();
});

describe("formatMessageTime", () => {
  const at = new Date(2027, 0, 2, 14, 30).getTime();

  it("shows just the local clock time for today, in the viewer's locale", () => {
    expect(formatMessageTime(at, new Date(2027, 0, 2, 9, 0).getTime(), "en-US")).toBe("2:30 PM");
    expect(formatMessageTime(at, new Date(2027, 0, 2, 23, 59).getTime(), "en-GB")).toBe("14:30");
    expect(formatMessageTime(at, new Date(2027, 0, 2, 23, 59).getTime(), "zh-CN")).toBe("14:30");
  });

  it("prefixes yesterday with the locale's relative day and still shows the time", () => {
    const now = new Date(2027, 0, 3, 9, 0).getTime();
    expect(formatMessageTime(at, now, "en-US")).toBe("Yesterday 2:30 PM");
    expect(formatMessageTime(at, now, "de-DE")).toBe("Gestern 14:30");
    expect(formatMessageTime(at, now, "zh-CN")).toBe("昨天 14:30");
  });

  it("shows a short date and time for earlier this year", () => {
    const now = new Date(2027, 2, 15, 9, 0).getTime();
    expect(formatMessageTime(at, now, "en-US")).toBe("Jan 2, 2:30 PM");
    expect(formatMessageTime(at, now, "en-GB")).toBe("2 Jan, 14:30");
  });

  it("includes the year for a date from another year", () => {
    const now = new Date(2027, 0, 2, 9, 0).getTime();
    const lastYear = new Date(2026, 11, 31, 14, 30).getTime();
    expect(formatMessageTime(lastYear, now, "en-US")).toBe("Dec 31, 2026, 2:30 PM");
  });

  it("uses the local calendar day across midnight, not a 24-hour window", () => {
    // At 00:10, a message from 00:05 is today while one from 23:50 is yesterday.
    const now = new Date(2027, 0, 3, 0, 10).getTime();
    const today = new Date(2027, 0, 3, 0, 5).getTime();
    const lateYesterday = new Date(2027, 0, 2, 23, 50).getTime();
    expect(formatMessageTime(today, now, "en-US")).toBe("12:05 AM");
    expect(formatMessageTime(lateYesterday, now, "en-US")).toBe("Yesterday 11:50 PM");
  });

  it("offers a full local timestamp for the hover title", () => {
    expect(formatFullTimestamp(at, "en-US")).toBe("Jan 2, 2027, 2:30 PM");
  });
});

describe("MessageTimestamp", () => {
  it("renders a semantic time element and refreshes across midnight", () => {
    const start = new Date(2027, 0,2, 23, 59, 30).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const at = new Date(2027, 0, 2, 23, 50).getTime();
    const { container, unmount } = render(<MessageTimestamp at={at} />);
    const time = container.querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe(new Date(at).toISOString());
    expect(time.getAttribute("title")).toBe(formatFullTimestamp(at));
    expect(time.textContent).toBe(formatMessageTime(at, start));
    const todayLabel = time.textContent;

    // Cross local midnight while the chat stays open.
    act(() => {
      vi.setSystemTime(new Date(2027, 0, 3, 0, 0, 1));
      vi.advanceTimersByTime(31_000);
    });
    expect(time.textContent).toBe(formatMessageTime(at, Date.now()));
    expect(time.textContent).not.toBe(todayLabel);
    expect(time.textContent).toContain("Yesterday");
    unmount();
  });

  it("renders nothing for the placeholder timestamp of a streaming reply", () => {
    const { container } = render(<MessageTimestamp at={0} />);
    expect(container.querySelector("time")).toBeNull();
  });
});
