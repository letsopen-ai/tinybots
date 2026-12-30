import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    const previewBtn = await screen.findByRole("button", { name: "Preview" });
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
    expect(screen.getByRole("button", { name: "Hide" })).toBeTruthy();
    expect(container.textContent).toContain("If the preview looks blank, download it.");

    // Escape closes when focus is inside the card chrome (not inside an iframe).
    fireEvent.keyDown(screen.getByRole("button", { name: "Hide" }), { key: "Escape" });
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("shows download fallback instead of mounting iframe for HTML files larger than 4 MB", async () => {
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Launch Plan")).toBeTruthy();
    expect(container.querySelector(".replyMediaMarkdown strong")?.textContent).toBe("Ready");
    expect(container.querySelector(".replyMediaMarkdown script")).toBeNull();
    expect(container.querySelector(".replyMediaMarkdown img")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("handles huge Markdown, 413, and 5xx text previews cleanly", async () => {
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    view413.unmount();

    fetchMock
      .mockResolvedValueOnce(Response.json({ ...smallMeta, fileId: "fl_500" }))
      .mockResolvedValueOnce(Response.json({ ...smallMeta, fileId: "fl_500" }))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }));
    renderMedia(specReply("File", { fileId: "fl_500", kind: "text" }));
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Couldn't load the preview. Download it instead.")).toBeTruthy();
  });

  it("renders PDF preview with always-visible Open and Download links", async () => {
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
    const openLink = await screen.findByRole("link", { name: "Open" });
    expect(openLink.getAttribute("href")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1`);
    expect(openLink.getAttribute("target")).toBe("_blank");
    expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");

    const downloadLink = screen.getByRole("link", { name: "Download" });
    expect(downloadLink.getAttribute("href")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1?download=1`);

    await user.click(screen.getByRole("button", { name: "Preview" }));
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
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
    await user.click(await screen.findByRole("button", { name: "Preview" }));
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
    await user.click(await screen.findByRole("button", { name: "Play" }));
    await waitFor(() =>
      expect(audView.container.querySelector("audio")?.getAttribute("src")).toBe(
        `/api/bots/${BOT_ID}/files/fl_aud2`,
      ),
    );
    // Initial mount + preview click recheck, zero extra /meta fetch from embedded ReplyAudio.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows offline (with Check again), update-required, and missing states", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(Response.json(makeMeta({ online: false, fileRelay: false, kind: "pdf" })))
      .mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: true, kind: "pdf" })));
    const offlineView = renderMedia(specReply("File", { fileId: "fl_off", kind: "pdf" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("link", { name: "Download" })).toBeTruthy();
    offlineView.unmount();

    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ online: true, fileRelay: false, kind: "pdf" })));
    const oldView = renderMedia(specReply("File", { fileId: "fl_old", kind: "pdf" }));
    expect(await screen.findByText("Update desktop app to access this file")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    oldView.unmount();

    fetchMock.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    renderMedia(specReply("File", { fileId: "fl_missing", kind: "other" }));
    expect(await screen.findByText("This file is no longer available.")).toBeTruthy();
  });

  it("recovers cleanly when clicking Try again after a /meta fetch error", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_fileretry", name: "doc.pdf", kind: "pdf" })));
    renderMedia(specReply("File", { fileId: "fl_fileretry", name: "doc.pdf", kind: "pdf" }));
    expect(await screen.findByText("Couldn't check this file.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: "Download" })).toBeTruthy();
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
    expect(await screen.findByRole("link", { name: "Download" })).toBeTruthy();
    expect(screen.queryByText("Preparing file…")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
