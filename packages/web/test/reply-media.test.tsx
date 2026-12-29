import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseReplyText, type SharedFileKind } from "@tinybots/protocol";
import { ReplyBlocks } from "../src/components/ReplyContent";
import { MAX_TEXT_PREVIEW_BYTES } from "../src/components/reply-ui/media";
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

  it("shows offline message when computer is offline", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ online: false })));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Clip" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(container.querySelector("audio")).toBeNull();
  });

  it("shows update prompt when machine lacks fileRelay capability", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ fileRelay: false })));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Clip" }));
    expect(await screen.findByText("Update desktop app to play this file")).toBeTruthy();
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

  it("surfaces playback error with retry button", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta()));
    const { container } = renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Clip" }));
    const audio = await waitFor(() => {
      const el = container.querySelector("audio");
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.error(audio);
    expect(await screen.findByText("Couldn't play this audio.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(container.querySelector("audio")).toBeTruthy();
  });

  it("handles missing botId without fetching", () => {
    renderMedia(specReply("Audio", { fileId: "fl_abc123", title: "Snapshot clip" }), {
      withHost: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Open in a live chat to play this audio.")).toBeTruthy();
    expect(screen.getByText("Snapshot clip")).toBeTruthy();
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

  it("renders HTML preview in an opaque-origin sandbox iframe only after click and closes on Escape", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_html1",
          name: "report.html",
          mime: "text/html",
          size: 12_000,
          kind: "html",
          durationMs: null,
        }),
      ),
    );
    const { container } = renderMedia(
      specReply("File", { fileId: "fl_html1", name: "report.html", kind: "html", size: 12_000 }),
    );
    const previewBtn = await screen.findByRole("button", { name: "Preview" });
    expect(container.querySelector("iframe")).toBeNull();
    await user.click(previewBtn);

    const frame = container.querySelector("iframe")!;
    expect(frame).toBeTruthy();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_html1/preview`);

    fireEvent.keyDown(frame, { key: "Escape" });
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("renders Markdown safely without raw HTML injection", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          makeMeta({
            fileId: "fl_md1",
            name: "notes.md",
            mime: "text/markdown",
            size: 120,
            kind: "markdown",
            durationMs: null,
          }),
        ),
      )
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

  it("refuses huge Markdown preview and offers Download instead", async () => {
    const user = userEvent.setup();
    const hugeSize = MAX_TEXT_PREVIEW_BYTES + 1024;
    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_huge",
          name: "huge.md",
          mime: "text/markdown",
          size: hugeSize,
          kind: "markdown",
          durationMs: null,
        }),
      ),
    );
    renderMedia(specReply("File", { fileId: "fl_huge", name: "huge.md", kind: "markdown", size: hugeSize }));
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    expect(
      await screen.findByText("This file is too large to preview here. Download it to view."),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const links = screen.getAllByRole("link", { name: "Download" });
    expect(links.every((l) => l.getAttribute("href") === `/api/bots/${BOT_ID}/files/fl_huge?download=1`)).toBe(true);
  });

  it("renders PDF preview with always-visible Open and Download links", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_pdf1",
          name: "deck.pdf",
          mime: "application/pdf",
          size: 250_000,
          kind: "pdf",
          durationMs: null,
        }),
      ),
    );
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
    const frame = container.querySelector("iframe")!;
    expect(frame).toBeTruthy();
    expect(frame.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_pdf1`);
  });

  it("renders video, image, and embedded audio previews without duplicate meta fetches", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_vid1",
          name: "clip.mp4",
          mime: "video/mp4",
          size: 1_500_000,
          kind: "video",
        }),
      ),
    );
    const videoView = renderMedia(specReply("File", { fileId: "fl_vid1", kind: "video" }));
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    const video = videoView.container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_vid1`);
    expect(video.getAttribute("preload")).toBe("metadata");
    videoView.unmount();

    fetchMock.mockResolvedValueOnce(
      Response.json(
        makeMeta({
          fileId: "fl_img1",
          name: "photo.png",
          mime: "image/png",
          size: 80_000,
          kind: "image",
        }),
      ),
    );
    const imgView = renderMedia(specReply("File", { fileId: "fl_img1", kind: "image" }));
    await user.click(await screen.findByRole("button", { name: "Preview" }));
    const img = imgView.container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`/api/bots/${BOT_ID}/files/fl_img1`);
    expect(img.getAttribute("loading")).toBe("lazy");
    imgView.unmount();

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ fileId: "fl_aud2", kind: "audio" })));
    const audView = renderMedia(specReply("File", { fileId: "fl_aud2", kind: "audio" }));
    await user.click(await screen.findByRole("button", { name: "Play" }));
    expect(audView.container.querySelector("audio")?.getAttribute("src")).toBe(
      `/api/bots/${BOT_ID}/files/fl_aud2`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows offline, update-required, and missing states", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ online: false, kind: "pdf" })));
    const offlineView = renderMedia(specReply("File", { fileId: "fl_off", kind: "pdf" }));
    expect(await screen.findByText("Computer offline — come back when online")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    offlineView.unmount();

    fetchMock.mockResolvedValueOnce(Response.json(makeMeta({ fileRelay: false, kind: "pdf" })));
    const oldView = renderMedia(specReply("File", { fileId: "fl_old", kind: "pdf" }));
    expect(await screen.findByText("Update desktop app to access this file")).toBeTruthy();
    oldView.unmount();

    fetchMock.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    renderMedia(specReply("File", { fileId: "fl_missing", kind: "other" }));
    expect(await screen.findByText("This file is no longer available.")).toBeTruthy();
  });
});
