import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseReplyText, type SharedFileKind } from "@tinybots/protocol";
import { ReplyBlocks } from "../src/components/ReplyContent";
import {
  MAX_HTML_PREVIEW_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
} from "../src/components/reply-ui/media";
import { AppStoreContext } from "../src/lib/AppContext";
import { createAppStore } from "../src/lib/store";

const BOT_ID = "bot_demo";
const HOST = { botId: BOT_ID, botName: "Sunny" };

function specReply(type: string, props: Record<string, unknown>) {
  return [
    "```spec",
    '{"op":"add","path":"/root","value":"item"}',
    JSON.stringify({ op: "add", path: "/elements/item", value: { type, props, children: [] } }),
    "```",
  ].join("\n");
}

function makeMeta(overrides: Partial<{
  fileId: string;
  name: string;
  mime: string;
  size: number;
  kind: SharedFileKind;
  mtimeMs: number;
  durationMs: number | null;
  online: boolean;
  fileRelay: boolean;
}> = {}) {
  return {
    fileId: "fl_abc123",
    name: "voice.mp3",
    mime: "audio/mpeg",
    size: 48_000,
    kind: "audio" as SharedFileKind,
    mtimeMs: 1_700_000_000_000,
    durationMs: 95_000,
    online: true,
    fileRelay: true,
    ...overrides,
  };
}

function renderMedia(
  reply: string,
  options: { withHost?: boolean; live?: boolean } = {},
) {
  const blocks = parseReplyText(reply).blocks;
  const store = createAppStore();
  return render(
    <AppStoreContext.Provider value={store}>
      <ReplyBlocks
        blocks={blocks}
        {...(options.withHost === false ? {} : { artifactHost: HOST })}
        {...(options.live ? { live: true } : {})}
      />
    </AppStoreContext.Provider>,
  );
}

describe("ReplyAudio", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders same-origin audio player, metadata, and download link when ready", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta()));
    const { container } = renderMedia(
      specReply("Audio", {
        fileId: "fl_abc123",
        title: "Morning memo",
        caption: "Quick studio check.",
        durationMs: 90_000,
      }),
    );

    await waitFor(() => expect(container.querySelector("audio")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/bots/${BOT_ID}/files/fl_abc123/meta`,
      expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
    );
    const audio = container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_abc123`);
    expect(audio.getAttribute("preload")).toBe("metadata");
    expect(audio.hasAttribute("controls")).toBe(true);
    expect(container.textContent).toContain("Morning memo");
    expect(container.textContent).toContain("voice.mp3");
    expect(container.textContent).toContain("Quick studio check.");
    expect(container.textContent).toContain("47 KB");
    expect(container.textContent).toContain("1:35");
    expect(container.textContent).toContain("Online");
    const download = screen.getByRole("link", { name: "Download Morning memo" });
    expect(download.getAttribute("href")).toBe(`/api/bots/${BOT_ID}/files/fl_abc123?download=1`);
  });

  it("shows offline message before fileRelay check and recovers via Check again", async () => {
    const user = userEvent.setup();
    // Production returns { online: false, fileRelay: false } for offline computers.
    fetchMock
      .mockResolvedValueOnce(Response.json(makeMeta({ online: false, fileRelay: false })))
      .mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: true })));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Clip" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(container.querySelector("audio")).toBeNull();
    expect(screen.queryByText("Update desktop app to play this file")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(container.querySelector("audio")).toBeTruthy());
  });

  it("shows update prompt when machine is online without fileRelay capability", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: false })));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Clip" }));
    expect(await screen.findByText("Update desktop app to play this file")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(container.querySelector("audio")).toBeNull();
  });

  it("handles 404 and 403 gracefully", async () => {
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 404 }));
    const first = renderMedia(specReply("Audio", { fileId: "fl_gone" }));
    expect(await screen.findByText("This audio is no longer available.")).toBeTruthy();
    first.unmount();

    fetchMock.mockResolvedValueOnce(new Response("denied", { status: 403 }));
    renderMedia(specReply("Audio", { fileId: "fl_denied" }));
    expect(await screen.findByText("This audio is no longer available.")).toBeTruthy();
  });

  it("surfaces playback error with retry button and resets on fileId change", async () => {
    const user = userEvent.setup();
    const store = createAppStore();
    fetchMock
      .mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_first" })))
      .mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_second", name: "next.mp3" })));
    const { container, rerender } = render(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks
          blocks={parseReplyText(specReply("Audio", { fileId: "fl_first", title: "First" })).blocks}
          artifactHost={HOST}
        />
      </AppStoreContext.Provider>,
    );
    const audio = await waitFor(() => {
      const el = container.querySelector("audio");
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.error(audio);
    expect(await screen.findByText("Couldn't play this audio.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(container.querySelector("audio")).toBeTruthy();

    fireEvent.error(container.querySelector("audio")!);
    expect(await screen.findByText("Couldn't play this audio.")).toBeTruthy();
    rerender(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks
          blocks={parseReplyText(specReply("Audio", { fileId: "fl_second", title: "Second" })).blocks}
          artifactHost={HOST}
        />
      </AppStoreContext.Provider>,
    );
    await waitFor(() =>
      expect(container.querySelector("audio")?.getAttribute("src")).toBe(
        `/api/bots/${BOT_ID}/files/fl_second`,
      ),
    );
    expect(screen.queryByText("Couldn't play this audio.")).toBeNull();
  });

  it("aborts cleanly when unmounted mid-fetch", async () => {
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
          init?.signal?.addEventListener("abort", () => resolve(new Response("aborted", { status: 499 })));
        }),
    );
    const view = renderMedia(specReply("Audio", { fileId: "fl_slow", title: "Slow" }));
    view.unmount();
    await act(async () => {
      resolveFetch(Response.json(makeMeta({ fileId: "fl_slow" })));
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("handles missing botId without fetching", () => {
    renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Snapshot clip" }), {
      withHost: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Open in a live chat to play this audio.")).toBeTruthy();
    expect(screen.getByText("Snapshot clip")).toBeTruthy();
  });

  it("recovers cleanly when clicking Try again after a /meta fetch error", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_retry" })));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_retry", title: "Retry clip" }));
    expect(await screen.findByText("Couldn't check this audio.")).toBeTruthy();
    expect(container.querySelector("audio")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(container.querySelector("audio")?.getAttribute("src")).toBe(
        `/api/bots/${BOT_ID}/files/fl_retry`,
      ),
    );
    expect(screen.queryByText("Couldn't check this audio.")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("transitions cleanly from live streaming to finished without glitches", async () => {
    const store = createAppStore();
    const blocks = parseReplyText(specReply("Audio", { fileId: "fl_stream", title: "Live clip" })).blocks;
    const { container, rerender } = render(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks blocks={blocks} artifactHost={HOST} live />
      </AppStoreContext.Provider>,
    );
    expect(screen.getByText("Preparing audio…")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.querySelector("audio")).toBeNull();

    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_stream" })));
    rerender(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks blocks={blocks} artifactHost={HOST} live={false} />
      </AppStoreContext.Provider>,
    );
    await waitFor(() =>
      expect(container.querySelector("audio")?.getAttribute("src")).toBe(
        `/api/bots/${BOT_ID}/files/fl_stream`,
      ),
    );
    expect(screen.queryByText("Preparing audio…")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("ReplyFile", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rechecks /meta on HTML preview click, mounts opaque-origin sandbox iframe, and closes cleanly", async () => {
    const user = userEvent.setup();
    const htmlMeta = makeMeta({
      fileId: "fl_html1",
      name: "report.html",
      mime: "text/html; charset=utf-8",
      size: 12_000,
      kind: "html",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(htmlMeta))
      .mockResolvedValueOnce(Response.json(htmlMeta));
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_html1", name: "report.html", kind: "html", size: 12_000 }),
    );
    const previewBtn = await screen.findByRole("button", { name: "Expand report.html" });
    expect(previewBtn.getAttribute("title")).toBe("Expand preview");
    expect(previewBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".replyMediaActions")).toBeNull();
    // MIME parameters are stripped in the displayed badge.
    expect(container.querySelector(".replyMediaMime")?.textContent).toBe("text/html");
    expect(container.querySelector("iframe")).toBeNull();

    await user.click(previewBtn);
    const frame = await waitFor(() => {
      const el = container.querySelector("iframe");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_html1/preview`);
    expect(container.querySelector(".replyMediaPreviewBar")).toBeNull();
    const collapseBtn = screen.getByRole("button", { name: "Collapse report.html" });
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    expect(collapseBtn.classList.contains("isExpanded")).toBe(true);
    expect(container.textContent).toContain("If the preview looks blank, download it.");

    // Escape closes when focus is inside the card chrome (not inside an iframe).
    fireEvent.keyDown(collapseBtn, { key: "Escape" });
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("shows offline message instead of mounting iframe when recheck finds computer offline", async () => {
    const user = userEvent.setup();
    const htmlMeta = makeMeta({
      fileId: "fl_html2",
      name: "report.html",
      mime: "text/html",
      size: 12_000,
      kind: "html",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(htmlMeta))
      .mockResolvedValueOnce(Response.json({ ...htmlMeta, online: false, fileRelay: false }));
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_html2", name: "report.html", kind: "html", size: 12_000 }),
    );
    await user.click(await screen.findByRole("button", { name: "Expand report.html" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("shows download fallback instead of mounting iframe for HTML files larger than 4 MB and hides fullscreen", async () => {
    const user = userEvent.setup();
    const hugeHtml = MAX_HTML_PREVIEW_BYTES + 1;
    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_htmlbig",
          name: "huge.html",
          mime: "text/html",
          size: hugeHtml,
          kind: "html",
          durationMs: null,
        }),
      ),
    );
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_htmlbig", name: "huge.html", kind: "html", size: hugeHtml }),
    );
    const expandBtn = await screen.findByRole("button", { name: "Expand huge.html" });
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    await user.click(expandBtn);
    expect(
      await screen.findByText("This HTML file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(container.querySelector("iframe")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renders Markdown safely without raw HTML injection", async () => {
    const user = userEvent.setup();
    const mdMeta = makeMeta({
      fileId: "fl_md1",
      name: "notes.md",
      mime: "text/markdown; charset=utf-8",
      size: 120,
      kind: "markdown",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(
        new Response("# Launch Plan\n\n**Ready** <script>alert(1)</script> <img src=x onerror=alert(2)>", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
      );
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_md1", name: "notes.md", kind: "markdown", size: 120 }),
    );
    await user.click(await screen.findByRole("button", { name: "Expand notes.md" }));
    expect(await screen.findByText("Launch Plan")).toBeTruthy();
    expect(container.querySelector(".replyMediaPreviewBar")).toBeNull();
    expect(container.querySelector(".replyMediaMarkdown strong")?.textContent).toBe("Ready");
    expect(container.querySelector(".replyMediaMarkdown script")).toBeNull();
    expect(container.querySelector(".replyMediaMarkdown img")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("handles huge Markdown, 413, and 5xx text previews cleanly and hides fullscreen", async () => {
    const user = userEvent.setup();
    const hugeSize = MAX_TEXT_PREVIEW_BYTES + 1024;
    const hugeMeta = makeMeta({
      fileId: "fl_huge",
      name: "huge.md",
      mime: "text/markdown",
      size: hugeSize,
      kind: "markdown",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(hugeMeta))
      .mockResolvedValueOnce(Response.json(hugeMeta));
    const hugeView = renderMedia(
      specReply("File", { fileId: "fl_huge", name: "huge.md", kind: "markdown", size: hugeSize }),
    );
    const hugeExpand = await screen.findByRole("button", { name: "Expand huge.md" });
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    await user.click(hugeExpand);
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    hugeView.unmount();

    const smallMeta = makeMeta({
      fileId: "fl_413",
      name: "big-body.txt",
      mime: "text/plain",
      size: 100,
      kind: "text",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(smallMeta))
      .mockResolvedValueOnce(Response.json(smallMeta))
      .mockResolvedValueOnce(new Response("too large", { status: 413 }));
    const view413 = renderMedia(specReply("File", { fileId: "fl_413", kind: "text" }));
    await user.click(await screen.findByRole("button", { name: "Expand big-body.txt" }));
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    view413.unmount();

    fetchMock
      .mockResolvedValueOnce(Response.json({ ...smallMeta, fileId: "fl_500", name: "broken.txt" }))
      .mockResolvedValueOnce(Response.json({ ...smallMeta, fileId: "fl_500", name: "broken.txt" }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    renderMedia(specReply("File", { fileId: "fl_500", kind: "text" }));
    await user.click(await screen.findByRole("button", { name: "Expand broken.txt" }));
    expect(await screen.findByText("Couldn't load the preview. Download it instead.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
  });

  it("renders PDF preview with always-visible Open and Download icon links and no fullscreen button", async () => {
    const user = userEvent.setup();
    const pdfMeta = makeMeta({
      fileId: "fl_pdf1",
      name: "deck.pdf",
      mime: "application/pdf",
      size: 250_000,
      kind: "pdf",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(pdfMeta))
      .mockResolvedValueOnce(Response.json(pdfMeta));
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_pdf1", name: "deck.pdf", kind: "pdf", size: 250_000 }),
    );
    const openLink = await screen.findByRole("link", { name: "Open deck.pdf in new tab" });
    expect(openLink.getAttribute("href")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1`);
    expect(openLink.getAttribute("target")).toBe("_blank");
    expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");
    expect(openLink.getAttribute("title")).toBe("Open in new tab");

    const downloadLink = screen.getByRole("link", { name: "Download deck.pdf" });
    expect(downloadLink.getAttribute("href")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1?download=1`);
    expect(downloadLink.getAttribute("title")).toBe("Download");
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Expand deck.pdf" }));
    const frame = await waitFor(() => {
      const el = container.querySelector("iframe");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(frame.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1`);
  });

  it("renders video, image, and embedded audio previews cleanly", async () => {
    const user = userEvent.setup();
    const vidMeta = makeMeta({
      fileId: "fl_vid1",
      name: "clip.mp4",
      mime: "video/mp4",
      size: 1_500_000,
      kind: "video",
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(vidMeta))
      .mockResolvedValueOnce(Response.json(vidMeta));
    const videoView = renderMedia(specReply("File", { fileId: "fl_vid1", kind: "video" }));
    await user.click(await screen.findByRole("button", { name: "Expand clip.mp4" }));
    const video = await waitFor(() => {
      const el = videoView.container.querySelector("video");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(video.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_vid1`);
    expect(video.getAttribute("preload")).toBe("metadata");
    videoView.unmount();

    const imgMeta = makeMeta({
      fileId: "fl_img1",
      name: "photo.png",
      mime: "image/png",
      size: 80_000,
      kind: "image",
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(imgMeta))
      .mockResolvedValueOnce(Response.json(imgMeta));
    const imgView = renderMedia(specReply("File", { fileId: "fl_img1", kind: "image" }));
    await user.click(await screen.findByRole("button", { name: "Expand photo.png" }));
    const img = await waitFor(() => {
      const el = imgView.container.querySelector("img");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(img.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_img1`);
    expect(img.getAttribute("loading")).toBe("lazy");
    imgView.unmount();

    fetchMock.mockClear();
    const audMeta = makeMeta({ fileId: "fl_aud2", kind: "audio" });
    fetchMock
      .mockResolvedValueOnce(Response.json(audMeta))
      .mockResolvedValueOnce(Response.json(audMeta));
    const audView = renderMedia(specReply("File", { fileId: "fl_aud2", kind: "audio" }));
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Expand voice.mp3" }));
    await waitFor(() =>
      expect(audView.container.querySelector("audio")?.getAttribute("src")).toBe(
        `/api/bots/${BOT_ID}/files/fl_aud2`,
      ),
    );
    // Initial mount + preview click recheck, zero extra /meta fetch from embedded ReplyAudio.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("opens markdown fullscreen from collapsed, preserves collapsed state on Esc, and restores focus", async () => {
    const user = userEvent.setup();
    const mdMeta = makeMeta({
      fileId: "fl_mdfull",
      name: "release-notes.md",
      mime: "text/markdown",
      size: 240,
      kind: "markdown",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(
        new Response(
          "# Release 2.0\n\nAll systems green.\n\n| Service | Status |\n| --- | --- |\n| API | OK |",
          { status: 200 },
        ),
      );
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_mdfull", name: "release-notes.md", kind: "markdown", size: 240 }),
    );

    const expandTrigger = await screen.findByRole("button", { name: "Fullscreen preview: release-notes.md" });
    const collapseToggle = screen.getByRole("button", { name: "Expand release-notes.md" });
    expect(expandTrigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(expandTrigger.getAttribute("title")).toBe("Fullscreen preview");
    expect(collapseToggle.getAttribute("aria-expanded")).toBe("false");

    // Simulate unfocused click (Safari behavior) from collapsed state.
    expect(document.activeElement).not.toBe(expandTrigger);
    fireEvent.click(expandTrigger);

    const dialog = await screen.findByRole("dialog", { name: "release-notes.md" });
    expect(await within(dialog).findByText("Release 2.0")).toBeTruthy();
    expect(within(dialog).getByText("All systems green.")).toBeTruthy();
    expect(dialog.querySelector(".resourceFullscreenMarkdown")).toBeTruthy();
    expect(dialog.querySelector(".resourceFullscreenMarkdown table")).toBeTruthy();
    expect(within(dialog).getByText("Service")).toBeTruthy();
    expect(dialog.querySelector(".tablePreviewButton")).toBeNull();

    // Esc closes fullscreen, returns focus to trigger, and leaves inline card collapsed.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expandTrigger));
    expect(collapseToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".replyMediaPreview")).toBeNull();

    // Expanding inline from collapsed starts a new preview session (fresh fetch),
    // and then opening & closing fullscreen reuses it without re-fetching text.
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(new Response("# Release 2.0\n\nAll systems green.", { status: 200 }));
    await user.click(collapseToggle);
    expect(await screen.findByText("Release 2.0")).toBeTruthy();
    await user.click(expandTrigger);
    const expandedDialog = await screen.findByRole("dialog", { name: "release-notes.md" });
    expect(within(expandedDialog).getByText("Release 2.0")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expandTrigger));
    expect(screen.getByRole("button", { name: "Collapse release-notes.md" }).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".replyMediaPreview")).toBeTruthy();
    // 1 initial meta + 1 fullscreen-from-collapsed meta + 1 fullscreen text + 1 inline expand meta + 1 fresh inline text = 5 (no duplicate text fetch on inline -> fullscreen).
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("refreshes cached markdown/text content when collapsing and reopening a preview", async () => {
    const user = userEvent.setup();
    const mdMeta = makeMeta({
      fileId: "fl_mdrefresh",
      name: "changelog.md",
      mime: "text/markdown",
      size: 160,
      kind: "markdown",
      durationMs: null,
    });
    const textUrl = `/api/bots/${BOT_ID}/files/fl_mdrefresh`;
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(new Response("# Version 1\n\nInitial draft.", { status: 200 }))
      .mockResolvedValueOnce(Response.json({ ...mdMeta, size: 190 }))
      .mockResolvedValueOnce(new Response("# Version 2\n\nUpdated on desktop.", { status: 200 }));

    renderMedia(
      specReply("File", { fileId: "fl_mdrefresh", name: "changelog.md", kind: "markdown", size: 160 }),
    );

    await user.click(await screen.findByRole("button", { name: "Expand changelog.md" }));
    expect(await screen.findByText("Version 1")).toBeTruthy();
    expect(screen.getByText("Initial draft.")).toBeTruthy();
    const textFetchCount = () =>
      fetchMock.mock.calls.filter(([url]) => url === textUrl).length;
    expect(textFetchCount()).toBe(1);

    await user.click(screen.getByRole("button", { name: "Collapse changelog.md" }));
    expect(screen.queryByText("Version 1")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Expand changelog.md" }));
    expect(await screen.findByText("Version 2")).toBeTruthy();
    expect(screen.getByText("Updated on desktop.")).toBeTruthy();
    expect(screen.queryByText("Version 1")).toBeNull();
    expect(textFetchCount()).toBe(2);
  });

  it("re-attempts text fetch on reopen after previous 413/404 failure and respects fresh meta size limit", async () => {
    const user = userEvent.setup();
    const txtMeta = makeMeta({
      fileId: "fl_txtrecover",
      name: "status.txt",
      mime: "text/plain",
      size: 120,
      kind: "text",
      durationMs: null,
    });
    const textUrl = `/api/bots/${BOT_ID}/files/fl_txtrecover`;
    fetchMock
      .mockResolvedValueOnce(Response.json(txtMeta))
      // Session 1: 413 too_large
      .mockResolvedValueOnce(Response.json(txtMeta))
      .mockResolvedValueOnce(new Response("too large", { status: 413 }))
      // Session 2: 404 not_found
      .mockResolvedValueOnce(Response.json(txtMeta))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      // Session 3: recovered 200
      .mockResolvedValueOnce(Response.json(txtMeta))
      .mockResolvedValueOnce(new Response("Recovered body", { status: 200 }))
      // Session 4: fresh meta reports size over limit -> too_large without fetching body
      .mockResolvedValueOnce(Response.json({ ...txtMeta, size: MAX_TEXT_PREVIEW_BYTES + 1 }));

    renderMedia(specReply("File", { fileId: "fl_txtrecover", name: "status.txt", kind: "text" }));
    const textFetchCount = () =>
      fetchMock.mock.calls.filter(([url]) => url === textUrl).length;

    await user.click(await screen.findByRole("button", { name: "Expand status.txt" }));
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(textFetchCount()).toBe(1);

    await user.click(screen.getByRole("button", { name: "Collapse status.txt" }));
    await user.click(screen.getByRole("button", { name: "Expand status.txt" }));
    expect(await screen.findByText("This file is no longer available.")).toBeTruthy();
    expect(textFetchCount()).toBe(2);

    await user.click(screen.getByRole("button", { name: "Collapse status.txt" }));
    await user.click(screen.getByRole("button", { name: "Expand status.txt" }));
    expect(await screen.findByText("Recovered body")).toBeTruthy();
    expect(textFetchCount()).toBe(3);

    await user.click(screen.getByRole("button", { name: "Collapse status.txt" }));
    await user.click(screen.getByRole("button", { name: "Expand status.txt" }));
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(textFetchCount()).toBe(3);
  });

  it("reuses already-fetched text when opening fullscreen from an expanded card and keeps inline preview on close", async () => {
    const user = userEvent.setup();
    const mdMeta = makeMeta({
      fileId: "fl_mdreuse",
      name: "guide.md",
      mime: "text/markdown",
      size: 180,
      kind: "markdown",
      durationMs: null,
    });
    const textUrl = `/api/bots/${BOT_ID}/files/fl_mdreuse`;
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(new Response("# Quickstart\n\nStep one.", { status: 200 }));

    const { container } = renderMedia(
      specReply("File", { fileId: "fl_mdreuse", name: "guide.md", kind: "markdown", size: 180 }),
    );
    const textFetchCount = () =>
      fetchMock.mock.calls.filter(([url]) => url === textUrl).length;

    await user.click(await screen.findByRole("button", { name: "Expand guide.md" }));
    expect(await screen.findByText("Quickstart")).toBeTruthy();
    expect(textFetchCount()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: "Fullscreen preview: guide.md" }));
    const dialog = await screen.findByRole("dialog", { name: "guide.md" });
    expect(within(dialog).getByText("Quickstart")).toBeTruthy();
    expect(within(dialog).getByText("Step one.")).toBeTruthy();
    expect(textFetchCount()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await user.click(within(dialog).getByRole("button", { name: "Close guide.md preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Collapse guide.md" }).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".replyMediaPreview")).toBeTruthy();
    expect(screen.getByText("Quickstart")).toBeTruthy();
    expect(textFetchCount()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("opens image fullscreen, closes on backdrop click and X, and hides fullscreen on load error", async () => {
    const user = userEvent.setup();
    const imgMeta = makeMeta({
      fileId: "fl_imgfull",
      name: "diagram.png",
      mime: "image/png",
      size: 64_000,
      kind: "image",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(imgMeta))
      .mockResolvedValueOnce(Response.json(imgMeta));
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_imgfull", name: "diagram.png", kind: "image" }),
    );
    const trigger = await screen.findByRole("button", { name: "Fullscreen preview: diagram.png" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "diagram.png" });
    const fullImg = within(dialog).getByRole("img", { name: "diagram.png" });
    expect(fullImg.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_imgfull`);

    // Clicking the image itself keeps fullscreen open; clicking the dark backdrop closes it.
    fireEvent.click(fullImg);
    expect(screen.getByRole("dialog", { name: "diagram.png" })).toBeTruthy();
    const backdrop = dialog.querySelector(".resourceFullscreenBody-image") as HTMLElement;
    fireEvent.click(backdrop);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // Inline image load error removes the fullscreen button.
    fetchMock.mockResolvedValueOnce(Response.json(imgMeta));
    await user.click(screen.getByRole("button", { name: "Expand diagram.png" }));
    const inlineImg = await waitFor(() => {
      const el = container.querySelector("img");
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.error(inlineImg);
    expect(await screen.findByText("Couldn't load this image. Download it instead.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fullscreen preview: diagram.png" })).toBeNull();
  });

  it("moves the exact same video element into fullscreen and back without remounting", async () => {
    const user = userEvent.setup();
    const vidMeta = makeMeta({
      fileId: "fl_vidfull",
      name: "demo.mp4",
      mime: "video/mp4",
      size: 1_200_000,
      kind: "video",
      durationMs: 12_000,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(vidMeta))
      .mockResolvedValueOnce(Response.json(vidMeta));
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_vidfull", name: "demo.mp4", kind: "video" }),
    );
    await user.click(await screen.findByRole("button", { name: "Expand demo.mp4" }));
    const inlineVideo = await waitFor(() => {
      const el = container.querySelector("video");
      expect(el).toBeTruthy();
      return el!;
    });
    const originalSrc = inlineVideo.getAttribute("src");
    expect(inlineVideo.hasAttribute("controls")).toBe(true);

    const trigger = screen.getByRole("button", { name: "Fullscreen preview: demo.mp4" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "demo.mp4" });
    const overlayVideo = dialog.querySelector("video");
    expect(overlayVideo).toBe(inlineVideo);
    expect(overlayVideo?.getAttribute("src")).toBe(originalSrc);
    expect(overlayVideo?.hasAttribute("controls")).toBe(true);
    expect(container.querySelector("video")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Close demo.mp4 preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    const returnedVideo = container.querySelector("video");
    expect(returnedVideo).toBe(inlineVideo);
    expect(returnedVideo?.getAttribute("src")).toBe(originalSrc);

    // Media error hides fullscreen button.
    fireEvent.error(returnedVideo!);
    expect(await screen.findByText("Couldn't play this video. Download it instead.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fullscreen preview: demo.mp4" })).toBeNull();
  });

  it("opens plain text and sandboxed HTML files in fullscreen", async () => {
    const user = userEvent.setup();
    const txtMeta = makeMeta({
      fileId: "fl_txtfull",
      name: "server.log",
      mime: "text/plain",
      size: 180,
      kind: "text",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(txtMeta))
      .mockResolvedValueOnce(Response.json(txtMeta))
      .mockResolvedValueOnce(new Response("INFO boot ok\nINFO ready", { status: 200 }));
    const txtView = renderMedia(
      specReply("File", { fileId: "fl_txtfull", name: "server.log", kind: "text" }),
    );
    await user.click(await screen.findByRole("button", { name: "Fullscreen preview: server.log" }));
    const txtDialog = await screen.findByRole("dialog", { name: "server.log" });
    expect(await within(txtDialog).findByText(/INFO boot ok/)).toBeTruthy();
    expect(txtDialog.querySelector(".resourceFullscreenText")).toBeTruthy();
    await user.click(within(txtDialog).getByRole("button", { name: "Close server.log preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    txtView.unmount();

    const htmlMeta = makeMeta({
      fileId: "fl_htmlfull",
      name: "dashboard.html",
      mime: "text/html",
      size: 4_000,
      kind: "html",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(htmlMeta))
      .mockResolvedValueOnce(Response.json(htmlMeta));
    renderMedia(specReply("File", { fileId: "fl_htmlfull", name: "dashboard.html", kind: "html" }));
    await user.click(await screen.findByRole("button", { name: "Fullscreen preview: dashboard.html" }));
    const htmlDialog = await screen.findByRole("dialog", { name: "dashboard.html" });
    const frame = htmlDialog.querySelector("iframe");
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame?.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_htmlfull/preview`);
  });

  it("hides fullscreen button for non-previewable states and unsupported kinds", async () => {
    const otherMeta = makeMeta({
      fileId: "fl_bin",
      name: "archive.zip",
      mime: "application/zip",
      size: 500_000,
      kind: "other",
      durationMs: null,
    });
    fetchMock.mockResolvedValueOnce(Response.json(otherMeta));
    const otherView = renderMedia(specReply("File", { fileId: "fl_bin", name: "archive.zip", kind: "other" }));
    expect(await screen.findByRole("link", { name: "Download archive.zip" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand/ })).toBeNull();
    otherView.unmount();

    const noHostView = renderMedia(
      specReply("File", { fileId: "fl_nohost", name: "notes.md", kind: "markdown" }),
      { withHost: false },
    );
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    noHostView.unmount();

    const liveView = renderMedia(
      specReply("File", { fileId: "fl_live", name: "notes.md", kind: "markdown" }),
      { live: true },
    );
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    liveView.unmount();

    // Offline recheck when opening fullscreen from collapsed must not open an empty shell.
    const mdMeta = makeMeta({
      fileId: "fl_mdoff",
      name: "notes.md",
      mime: "text/markdown",
      size: 200,
      kind: "markdown",
      durationMs: null,
    });
    fetchMock
      .mockResolvedValueOnce(Response.json(mdMeta))
      .mockResolvedValueOnce(Response.json({ ...mdMeta, online: false, fileRelay: false }));
    renderMedia(specReply("File", { fileId: "fl_mdoff", name: "notes.md", kind: "markdown" }));
    fireEvent.click(await screen.findByRole("button", { name: "Fullscreen preview: notes.md" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
  });

  it("shows offline (with Check again), update-required, and missing states", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(Response.json(makeMeta({ online: false, fileRelay: false, kind: "pdf", name: "spec.pdf" })))
      .mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: true, kind: "pdf", name: "spec.pdf" })));
    const offlineView = renderMedia(specReply("File", { fileId: "fl_off", kind: "pdf" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("link", { name: "Download spec.pdf" })).toBeTruthy();
    offlineView.unmount();

    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: false, kind: "pdf" })));
    const oldView = renderMedia(specReply("File", { fileId: "fl_old", kind: "pdf" }));
    expect(await screen.findByText("Update desktop app to access this file")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
    oldView.unmount();

    fetchMock.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    renderMedia(specReply("File", { fileId: "fl_missing", kind: "other" }));
    expect(await screen.findByText("This file is no longer available.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();
  });

  it("recovers cleanly when clicking Try again after a /meta fetch error", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_fileretry", name: "doc.pdf", kind: "pdf" })));
    renderMedia(specReply("File", { fileId: "fl_fileretry", name: "doc.pdf", kind: "pdf" }));
    expect(await screen.findByText("Couldn't check this file.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Fullscreen preview/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Download doc.pdf" })).toBeTruthy();
    expect(screen.queryByText("Couldn't check this file.")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("transitions cleanly from live streaming to finished without glitches", async () => {
    const store = createAppStore();
    const blocks = parseReplyText(
      specReply("File", { fileId: "fl_filestream", name: "notes.pdf", kind: "pdf" }),
    ).blocks;
    const { rerender } = render(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks blocks={blocks} artifactHost={HOST} live />
      </AppStoreContext.Provider>,
    );
    expect(screen.getByText("Preparing file…")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      Response.json(makeMeta({ fileId: "fl_filestream", name: "notes.pdf", kind: "pdf" })),
    );
    rerender(
      <AppStoreContext.Provider value={store}>
        <ReplyBlocks blocks={blocks} artifactHost={HOST} live={false} />
      </AppStoreContext.Provider>,
    );
    expect(await screen.findByRole("link", { name: "Download notes.pdf" })).toBeTruthy();
    expect(screen.queryByText("Preparing file…")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
