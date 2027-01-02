import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyBlocks } from "../src/components/ReplyContent";
import { setAppearance } from "../src/lib/appearance";
import { createDraftSuggester, createRateLimiter, parseArtifactMessage } from "../src/lib/artifact-bridge";

describe("artifact bridge messages", () => {
  it("accepts only the exact shapes and clamps heights", () => {
    expect(parseArtifactMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(parseArtifactMessage({ type: "resize", height: 5 })).toEqual({ type: "resize", height: 120 });
    expect(parseArtifactMessage({ type: "resize", height: 400.4 })).toEqual({ type: "resize", height: 400 });
    expect(parseArtifactMessage({ type: "resize", height: 1e9 })).toEqual({ type: "resize", height: 1200 });
    expect(parseArtifactMessage({ type: "suggestMessage", text: " a\u202Eb\nc\u0000 " })).toEqual({
      type: "suggestMessage",
      text: "ab\nc",
    });
    for (const bad of [
      null,
      "resize",
      [],
      { type: "resize" },
      { type: "resize", height: "400" },
      { type: "resize", height: Number.NaN },
      { type: "resize", height: Number.POSITIVE_INFINITY },
      { type: "resize", height: 400, extra: 1 },
      { type: "suggestMessage", text: "x", send: true },
      { type: "suggestMessage", text: "  " },
      { type: "suggestMessage", text: "x".repeat(1501) },
      { type: "suggestMessage", text: { toString: () => "x" } },
      { type: "send", text: "x" },
      { type: "theme", scheme: "dark" },
    ]) {
      expect(parseArtifactMessage(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("limits rates and never loses or piles up draft text", () => {
    let at = 0;
    const allow = createRateLimiter(2, 1000, () => at);
    expect([allow(), allow(), allow()]).toEqual([true, true, false]);
    at = 1000;
    expect(allow()).toBe(true);

    const suggest = createDraftSuggester();
    expect(suggest("", "one")).toBe("one");
    expect(suggest("one", "two")).toBe("two");
    expect(suggest("my words", "three")).toBe("my words\nthree");
    expect(suggest("my words\nthree", "four")).toBe("my words\nfour");
  });
});

describe("artifact viewer", () => {
  const onSuggest = vi.fn();
  const html = { id: "b1", type: "artifact", artifactId: "artifact_1", title: "Counter", kind: "html", height: 300 };
  const show = (block: object, isNew = false) =>
    render(<ReplyBlocks blocks={[block]} artifactHost={{ botId: "bot 1", botName: "Sunny", onSuggest, isNew }} />);
  const frame = () => document.querySelector("iframe");
  const say = (data: unknown, overrides: Partial<MessageEventInit> = {}) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data, origin: "null", source: frame()!.contentWindow, ...overrides }),
      );
    });

  beforeEach(() => {
    onSuggest.mockReset();
    setAppearance("light");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("runs HTML only after a click, in a scripts-only sandbox, and stops", () => {
    show(html);
    expect(screen.getByText("Made by Sunny")).toBeTruthy();
    expect(screen.getByText("Interactive")).toBeTruthy();
    expect(frame()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame()!.getAttribute("src")).toBe("/api/bots/bot%201/artifacts/artifact_1?scheme=light");
    expect(frame()!.style.height).toBe("300px");
    fireEvent.click(screen.getByRole("button", { name: "Stop Counter" }));
    expect(frame()).toBeNull();
    expect(screen.getByRole("button", { name: "Run" })).toBeTruthy();
  });

  it("starts new HTML by itself in the same sandbox, keeps the warning, and stays stopped", () => {
    const view = show(html, true);
    expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    expect(screen.getByText(/Don't type passwords or keys/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop Counter" }));
    view.rerender(
      <ReplyBlocks blocks={[html]} artifactHost={{ botId: "bot 1", botName: "Sunny", onSuggest, isNew: true }} />,
    );
    expect(frame()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(frame()).not.toBeNull();
  });

  it("waits until new HTML is close to the screen", () => {
    let seen: (entries: Array<{ isIntersecting: boolean }>) => void = () => undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof seen) {
          seen = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    show(html, true);
    act(() => seen([{ isIntersecting: false }]));
    expect(frame()).toBeNull();
    act(() => seen([{ isIntersecting: true }]));
    expect(frame()).not.toBeNull();
  });

  it("listens only to its own frame and only fills the composer", () => {
    show(html);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    say({ type: "resize", height: 500 }, { source: window });
    say({ type: "resize", height: 500 }, { origin: "https://evil.example" });
    expect(frame()!.style.height).toBe("300px");
    say({ type: "resize", height: 500 });
    expect(frame()!.style.height).toBe("500px");
    say({ type: "suggestMessage", text: "Ask this" });
    say({ type: "suggestMessage", text: "Again at once" });
    expect(onSuggest.mock.calls).toEqual([["Ask this"]]);
    expect(screen.getByText(/Nothing is sent until you send it/)).toBeTruthy();
  });

  it("draws diagrams without a click, ignores their suggestions and sends theme changes", () => {
    show({ ...html, kind: "mermaid", title: "Plan" });
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    const src = frame()!.getAttribute("src");
    const post = vi.spyOn(frame()!.contentWindow!, "postMessage").mockImplementation(() => undefined);
    say({ type: "ready" });
    act(() => setAppearance("dark"));
    expect(post).toHaveBeenLastCalledWith({ type: "theme", scheme: "dark" }, "*");
    expect(frame()!.getAttribute("src")).toBe(src);
    say({ type: "suggestMessage", text: "x" });
    expect(onSuggest).not.toHaveBeenCalled();
  });

  it("offers another try when the frame never reports in", () => {
    vi.useFakeTimers();
    show(html);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    act(() => void vi.advanceTimersByTime(4000));
    expect(frame()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    say({ type: "ready" });
    act(() => void vi.advanceTimersByTime(4000));
    expect(frame()).not.toBeNull();
  });

  it("shows source as text, and full screen keeps the running frame", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<script>x</script>")));
    show(html);
    expect(document.querySelector(".artifactTools")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const running = frame();
    const expandBtn = screen.getByRole("button", { name: "Fullscreen preview: Counter" });
    expect(expandBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(expandBtn.getAttribute("title")).toBe("Fullscreen preview");
    fireEvent.click(expandBtn);
    const dialog = screen.getByRole("dialog", { name: "Counter" });
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector(".resourceFullscreenBar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close Counter preview" })).toBeTruthy();
    expect(frame()).toBe(running);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(frame()).toBe(running);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Fullscreen preview: Counter" }));
    const sourceBtn = screen.getByRole("button", { name: "View source" });
    expect(sourceBtn.getAttribute("title")).toBe("View source");
    expect(sourceBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(sourceBtn);
    await waitFor(() => expect(screen.getByLabelText("Source").textContent).toBe("<script>x</script>"));
    const hideSourceBtn = screen.getByRole("button", { name: "Hide source" });
    expect(hideSourceBtn.getAttribute("aria-expanded")).toBe("true");
    expect(hideSourceBtn.classList.contains("isActive")).toBe(true);
    expect(fetch).toHaveBeenCalledWith("/api/bots/bot%201/artifacts/artifact_1/source", expect.anything());
  });

  it("supports top-right Run icon, un-run fullscreen with Run + safety note, and hides fullscreen on failure", () => {
    vi.useFakeTimers();
    show(html);
    // Top-right cluster has Run icon, View source icon, Fullscreen icon.
    const runIcon = screen.getByRole("button", { name: "Run Counter" });
    expect(runIcon.getAttribute("title")).toBe("Run");
    const expandBtn = screen.getByRole("button", { name: "Fullscreen preview: Counter" });
    fireEvent.click(expandBtn);

    // Un-run fullscreen shows Run button and safety note (never a blank shell).
    const dialog = screen.getByRole("dialog", { name: "Counter" });
    expect(dialog).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run" })).toBeTruthy();
    expect(screen.getByText(/Don't type passwords or keys/)).toBeTruthy();

    // Close via X returns focus to expand trigger.
    fireEvent.click(screen.getByRole("button", { name: "Close Counter preview" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Fullscreen preview: Counter" }));

    // Starting via header Run icon swaps to Stop icon and times out to failed state without fullscreen.
    fireEvent.click(screen.getByRole("button", { name: "Run Counter" }));
    expect(screen.getByRole("button", { name: "Stop Counter" }).getAttribute("title")).toBe("Stop");
    act(() => void vi.advanceTimersByTime(4000));
    expect(screen.getByText("Couldn't load this. It may no longer be stored.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fullscreen preview: Counter" })).toBeNull();
  });

  it("shows only source and fullscreen icon controls on diagram artifacts", () => {
    show({ ...html, kind: "mermaid", title: "Plan" });
    expect(screen.queryByRole("button", { name: "Run Plan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop Plan" })).toBeNull();
    expect(screen.getByRole("button", { name: "View source" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fullscreen preview: Plan" })).toBeTruthy();
  });

  it("names a failed artifact and still draws older blocks beside it", () => {
    show({ id: "b1", type: "broken", raw: "<p>", reason: "It is larger than 512 KB.", source: "artifact" });
    expect(screen.getByText("Couldn't show this artifact.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show source" })).toBeTruthy();
  });
});
