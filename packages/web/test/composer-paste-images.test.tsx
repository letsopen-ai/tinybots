import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_ATTACHMENT_BYTES } from "@tinybots/protocol";
import App from "../src/App";
import { ComposerBox } from "../src/components/Composer";
import { pendingClipboardPastes } from "../src/lib/paste-queue";
import { createAppStore, type AppStore } from "../src/lib/store";
import { serverWithBot } from "./fake-live";

const PNG_BYTES = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l8K0WQAAAABJRU5ErkJggg=="),
  (char) => char.charCodeAt(0),
);

let store: AppStore | null = null;

afterEach(() => {
  store?.destroy();
  store = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

function stubAttachmentsFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/attachments/")) {
      return Promise.resolve(
        new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function setup({ mobile = false }: { mobile?: boolean } = {}) {
  if (mobile) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 800px"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
  }
  const { server, session } = serverWithBot();
  server.config.autoReply = false;
  store = createAppStore({ transport: server, storage: null });
  const user = userEvent.setup();
  render(<App store={store} />);
  const input = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
  return { server, session, user, input };
}

function pngFile(name = "photo.png"): File {
  return new File([PNG_BYTES], name, { type: "image/png" });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function slowWrappers(name: string, gate: Promise<void>) {
  const itemFile = pngFile(name);
  const listedFile = pngFile(name);
  const readItem = itemFile.arrayBuffer.bind(itemFile);
  const readListed = listedFile.arrayBuffer.bind(listedFile);
  const itemRead = vi.fn(async () => {
    await gate;
    return readItem();
  });
  const listedRead = vi.fn(async () => {
    await gate;
    return readListed();
  });
  Object.defineProperty(itemFile, "arrayBuffer", { value: itemRead });
  Object.defineProperty(listedFile, "arrayBuffer", { value: listedRead });
  return { itemFile, listedFile, itemRead, listedRead };
}

interface FakeClipboardItem {
  kind: string;
  type: string;
  getAsFile?: () => File | null;
}

function clipboardData({
  text = "",
  files = [],
  items,
}: {
  text?: string;
  files?: File[];
  items?: FakeClipboardItem[];
}) {
  return {
    getData: (type: string) => (type === "text" ? text : ""),
    files,
    items: items ?? files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
  };
}

function pasted(server: ReturnType<typeof serverWithBot>["server"]) {
  return server.calls.filter((call) => call.method === "uploadAttachment");
}

function sends(server: ReturnType<typeof serverWithBot>["server"]) {
  return server.calls.filter((call) => call.method === "sendMessage");
}

describe("pasting clipboard images into the chat composer", () => {
  it("attaches an image-only paste from clipboardData.files, previews it, and sends it alone", async () => {
    const { server, session, user, input } = await setup();
    stubAttachmentsFetch();
    const photo = pngFile("photo.png");

    const notCancelled = fireEvent.paste(input, {
      clipboardData: clipboardData({ files: [photo], items: [] }),
    });
    expect(notCancelled).toBe(true);

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("photo.png")).toBeTruthy();
    const preview = within(tray).getByAltText("photo.png") as HTMLImageElement;
    expect(preview.getAttribute("src")).toMatch(/^blob:tinybot-test-/);
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());

    expect(pasted(server)).toHaveLength(1);
    expect(pasted(server)[0]?.args[1]).toMatchObject({
      sessionId: session.id,
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
    });

    // An image alone is enough to send.
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await user.click(send);
    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({
      text: "",
      attachmentIds: [expect.stringMatching(/^att_/)],
    });
    await screen.findByRole("button", { name: "Open image: photo.png" });
    expect(screen.queryByLabelText("Pending attachments")).toBeNull();
  });

  it("reads images from clipboardData.items when clipboardData.files is empty", async () => {
    const { server, input } = await setup();
    stubAttachmentsFetch();
    const image = pngFile("items-only.png");

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [],
        items: [
          { kind: "string", type: "text/plain" },
          { kind: "file", type: "image/png", getAsFile: () => image },
        ],
      }),
    });

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("items-only.png")).toBeTruthy();
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    expect(pasted(server)).toHaveLength(1);
    expect(pasted(server)[0]?.args[1]).toMatchObject({
      name: "items-only.png",
      mimeType: "image/png",
      kind: "image",
    });
    expect(store!.getState().sessions[0]?.pendingAttachments?.[0]?.size).toBe(image.size);
  });

  it("attaches every pasted image once, in order, and lets one be removed", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    const first = pngFile("first.png");
    const second = new File([PNG_BYTES], "", { type: "image/png" });

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [],
        items: [
          { kind: "file", type: "image/png", getAsFile: () => first },
          { kind: "file", type: "image/png", getAsFile: () => second },
        ],
      }),
    });

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("first.png")).toBeTruthy();
    expect(within(tray).getByText("pasted-image-1.png")).toBeTruthy();
    expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
      "first.png",
      "pasted-image-1.png",
    ]);
    await waitFor(() => expect(within(tray).getAllByText(/Ready/)).toHaveLength(2));
    expect(pasted(server).map((call) => (call.args[1] as { name: string }).name)).toEqual([
      "first.png",
      "pasted-image-1.png",
    ]);

    await user.click(screen.getByRole("button", { name: "Remove attachment: first.png" }));
    await waitFor(() => expect(within(tray).queryByText("first.png")).toBeNull());
    expect(within(tray).getByText("pasted-image-1.png")).toBeTruthy();
    expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
      "pasted-image-1.png",
    ]);
  });

  it("attaches an image only once when the clipboard exposes it through both items and files", async () => {
    const { server, input } = await setup();
    stubAttachmentsFetch();

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [pngFile("duplicate.png")],
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => pngFile("duplicate.png"),
          },
        ],
      }),
    });

    const tray = await screen.findByLabelText("Pending attachments");
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    expect(store!.getState().sessions[0]?.pendingAttachments).toHaveLength(1);
    expect(pasted(server)).toHaveLength(1);
  });

  it("keeps pasting mixed text and image together without cancelling the text", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    const text = "Look at this screenshot";
    const photo = pngFile("screen.png");

    const notCancelled = fireEvent.paste(input, {
      clipboardData: clipboardData({
        text,
        files: [photo],
        items: [
          { kind: "string", type: "text/plain" },
          { kind: "file", type: "image/png", getAsFile: () => photo },
        ],
      }),
    });
    expect(notCancelled).toBe(true);
    // Browsers insert the pasted text themselves once the event is not cancelled.
    fireEvent.change(input, { target: { value: text } });
    expect(input.value).toBe(text);
    expect(store!.getState().sessions[0]?.draft).toBe(text);

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("screen.png")).toBeTruthy();
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());

    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({
      text,
      attachmentIds: [expect.stringMatching(/^att_/)],
    });
    await screen.findByText(text);
    await screen.findByRole("button", { name: "Open image: screen.png" });
  });

  it("keeps plain text paste and the paste-length warning unchanged", async () => {
    const { user, input } = await setup();

    await user.click(input);
    await user.paste("hello from the clipboard");
    expect(input.value).toBe("hello from the clipboard");
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);
    expect(screen.queryByLabelText("Pending attachments")).toBeNull();

    // Clipboard data without files/items (as in the existing limit test) is a clean no-op.
    fireEvent.paste(input, { clipboardData: { getData: () => "a".repeat(100_001) } });
    fireEvent.change(input, { target: { value: "a".repeat(100_000) } });
    expect(screen.getByText(/part of it was left out/)).toBeTruthy();
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);

    fireEvent.change(input, { target: { value: "short" } });
    expect(screen.queryByText(/part of it was left out/)).toBeNull();
  });

  it("shows the normal attachment errors for unsupported and oversized pasted images", async () => {
    const { server, input } = await setup();
    stubAttachmentsFetch();

    const bitmap = new File([Uint8Array.from([1, 2, 3])], "scan.bmp", { type: "image/bmp" });
    fireEvent.paste(input, { clipboardData: clipboardData({ files: [bitmap] }) });
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Only PNG, JPEG, WebP and GIF images are accepted\./,
    );
    expect(screen.queryByLabelText("Pending attachments")).toBeNull();
    expect(pasted(server)).toHaveLength(0);

    const huge = new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "huge.png", {
      type: "image/png",
    });
    fireEvent.paste(input, { clipboardData: clipboardData({ files: [huge] }) });
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/"huge\.png" is larger than 6 MiB\./),
    );
    expect(screen.queryByLabelText("Pending attachments")).toBeNull();
    expect(pasted(server)).toHaveLength(0);
  });

  it("keeps a batch validation error visible without duplicating it for fresh wrappers", async () => {
    const { server, input } = await setup();
    stubAttachmentsFetch();
    const goodFile = pngFile("good.png");
    const goodItem = pngFile("good.png");
    const bitmapFile = new File([Uint8Array.from([1, 2, 3])], "bad.bmp", { type: "image/bmp" });
    const bitmapItem = new File([Uint8Array.from([1, 2, 3])], "bad.bmp", { type: "image/bmp" });

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [goodFile, bitmapFile],
        items: [
          { kind: "file", type: "image/png", getAsFile: () => goodItem },
          { kind: "file", type: "image/bmp", getAsFile: () => bitmapItem },
        ],
      }),
    });

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("good.png")).toBeTruthy();
    expect(within(tray).queryByText("bad.bmp")).toBeNull();
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    const alertText = screen.getByRole("alert").textContent ?? "";
    expect(alertText).toBe("Only PNG, JPEG, WebP and GIF images are accepted.");
    expect(pasted(server)).toHaveLength(1);
    expect(pasted(server)[0]?.args[1]).toMatchObject({ name: "good.png", kind: "image" });
  });

  it("retries a failed upload of a pasted image just like a picked one", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    const uploadSpy = vi
      .spyOn(server, "uploadAttachment")
      .mockRejectedValueOnce(new Error("Upload boom"));

    fireEvent.paste(input, { clipboardData: clipboardData({ files: [pngFile("retry.png")] }) });
    const tray = await screen.findByLabelText("Pending attachments");
    await waitFor(() => expect(within(tray).getByText(/Upload failed/)).toBeTruthy());
    expect(within(tray).getByRole("alert").textContent).toBe("Upload boom");
    expect(within(tray).getByAltText("retry.png")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Retry upload: retry.png" }));
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    expect(within(tray).queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Remove attachment: retry.png" }));
    await waitFor(() => expect(screen.queryByLabelText("Pending attachments")).toBeNull());
  });

  it("does not attach pasted images while the composer's attachments are disabled", async () => {
    const onAddFiles = vi.fn();
    render(
      <ComposerBox
        botName="Sunny"
        placeholder="Message Sunny…"
        value=""
        disabled
        allowAttachments
        pasteSessionId="disabled-composer-session"
        onChange={() => {}}
        onSubmit={() => {}}
        onAddFiles={onAddFiles}
      />,
    );
    const input = screen.getByLabelText("Message");
    fireEvent.paste(input, { clipboardData: clipboardData({ files: [pngFile("offline.png")] }) });
    expect(pendingClipboardPastes("disabled-composer-session")).toBe(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(pendingClipboardPastes("disabled-composer-session")).toBe(0);
    expect(onAddFiles).not.toHaveBeenCalled();
  });

  it("keeps the Deck composer text-only on mixed text and image paste", async () => {
    const { server } = await setup();
    stubAttachmentsFetch();
    act(() => store!.openDeck("bot_1"));

    const deckInput = (await screen.findByLabelText(/Message .+ in a new chat/)) as HTMLTextAreaElement;
    expect(screen.queryByRole("button", { name: "Add attachment" })).toBeNull();

    const text = "Start a new chat without attachments";
    const photo = pngFile("deck-ignored.png");
    const notCancelled = fireEvent.paste(deckInput, {
      clipboardData: clipboardData({
        text,
        files: [photo],
        items: [
          { kind: "string", type: "text/plain" },
          { kind: "file", type: "image/png", getAsFile: () => photo },
        ],
      }),
    });
    expect(notCancelled).toBe(true);
    fireEvent.change(deckInput, { target: { value: text } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(deckInput.value).toBe(text);
    expect(screen.queryByLabelText("Pending attachments")).toBeNull();
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);
    expect(pasted(server)).toHaveLength(0);
  });

  it("does not duplicate fresh wrappers when pending attachments are removed during an async read", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();

    const initial = [1, 2, 3, 4, 5].map((index) => pngFile(`existing-${index}.png`));
    fireEvent.paste(input, { clipboardData: clipboardData({ files: initial, items: [] }) });
    const tray = await screen.findByLabelText("Pending attachments");
    await waitFor(() => expect(within(tray).getAllByText(/Ready/)).toHaveLength(5));
    expect(pasted(server)).toHaveLength(5);

    const gateA = deferred<void>();
    const { itemFile: aItem, listedFile: aFile, itemRead: aItemRead } = slowWrappers(
      "a.png",
      gateA.promise,
    );
    const bItem = pngFile("b.png");
    const bFile = pngFile("b.png");
    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [aFile, bFile],
        items: [
          { kind: "file", type: "image/png", getAsFile: () => aItem },
          { kind: "file", type: "image/png", getAsFile: () => bItem },
        ],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(aItemRead).toHaveBeenCalledTimes(1);

    // Remove two existing attachments while A's byte read is still pending.
    await user.click(screen.getByRole("button", { name: "Remove attachment: existing-1.png" }));
    await user.click(screen.getByRole("button", { name: "Remove attachment: existing-2.png" }));
    await waitFor(() =>
      expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
        "existing-3.png",
        "existing-4.png",
        "existing-5.png",
      ]),
    );

    gateA.resolve();
    await waitFor(() =>
      expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
        "existing-3.png",
        "existing-4.png",
        "existing-5.png",
        "a.png",
        "b.png",
      ]),
    );
    await waitFor(() => expect(within(tray).getAllByText(/Ready/)).toHaveLength(5));
    const uploadedNames = pasted(server).map((call) => (call.args[1] as { name: string }).name);
    expect(uploadedNames).toHaveLength(7);
    expect(uploadedNames.slice(0, 5)).toEqual([
      "existing-1.png",
      "existing-2.png",
      "existing-3.png",
      "existing-4.png",
      "existing-5.png",
    ]);
    expect(uploadedNames.slice(5).sort()).toEqual(["a.png", "b.png"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("waits for a pending pasted-image read before sending the message", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    const gate = deferred<void>();
    const { itemFile, listedFile, itemRead, listedRead } = slowWrappers("slow.png", gate.promise);

    await user.type(input, "Send with image");
    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [listedFile],
        items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(itemRead).toHaveBeenCalledTimes(1);
    expect(listedRead).toHaveBeenCalledTimes(1);

    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    // Other send paths (such as a Thread recovery button) share this guard.
    act(() => store!.sendMessage("Recovery send", store!.getState().sessions[0]!.id));
    await act(async () => {
      await Promise.resolve();
    });
    expect(sends(server)).toHaveLength(0);
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);

    gate.resolve();
    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("slow.png")).toBeTruthy();
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    expect(
      (screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({
      text: "Send with image",
      attachmentIds: [expect.stringMatching(/^att_/)],
    });
  });

  it("keeps queued pastes ordered and deduped after earlier pastes land", async () => {
    const { input } = await setup();
    stubAttachmentsFetch();
    const gate = deferred<void>();
    const { itemFile, listedFile } = slowWrappers("held.png", gate.promise);
    for (const file of [itemFile, listedFile]) {
      Object.defineProperty(file, "size", { value: 1024 * 1024 });
    }
    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [listedFile],
        items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const freshBatch = () => {
      const large = [1, 2, 3, 4].map((index) => {
        const file = new File([Uint8Array.of(index)], `large-${index}.png`, {
          type: "image/png",
        });
        Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES });
        return file;
      });
      return [...large, new File([PNG_BYTES], "tiny.png", { type: "image/png" })];
    };
    const fileBatch = freshBatch();
    const itemBatch = freshBatch();
    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: fileBatch,
        items: itemBatch.map((file) => ({
          kind: "file",
          type: "image/png",
          getAsFile: () => file,
        })),
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);

    gate.resolve();
    await screen.findByLabelText("Pending attachments");
    await waitFor(() =>
      expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
        "held.png",
        "large-1.png",
        "large-2.png",
        "large-3.png",
        "tiny.png",
      ]),
    );
  });

  it("applies rapid pastes in event order even when the first read resolves later", async () => {
    const { server, input } = await setup();
    stubAttachmentsFetch();
    const gate = deferred<void>();
    const { itemFile, listedFile, itemRead } = slowWrappers("first-slow.png", gate.promise);

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [listedFile],
        items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(itemRead).toHaveBeenCalledTimes(1);

    const second = pngFile("second-fast.png");
    fireEvent.paste(input, { clipboardData: clipboardData({ files: [second] }) });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // The faster second paste may not overtake the still-reading first one.
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);

    gate.resolve();
    const tray = await screen.findByLabelText("Pending attachments");
    await waitFor(() =>
      expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
        "first-slow.png",
        "second-fast.png",
      ]),
    );
    await waitFor(() => expect(within(tray).getAllByText(/Ready/)).toHaveLength(2));
    expect(pasted(server).map((call) => (call.args[1] as { name: string }).name)).toEqual([
      "first-slow.png",
      "second-fast.png",
    ]);
  });

  it("keeps a pending paste guarded and ordered across a composer remount", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    const gate = deferred<void>();
    const { itemFile, listedFile, itemRead } = slowWrappers("before-deck.png", gate.promise);

    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [listedFile],
        items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(itemRead).toHaveBeenCalledTimes(1);

    // Opening the Deck unmounts the chat composer while the read is pending.
    act(() => store!.openDeck("bot_1"));
    act(() => store!.closeDeck());
    const inputAgain = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
    await user.type(inputAgain, "After remount");
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(inputAgain, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sends(server)).toHaveLength(0);

    // A second paste after remount stays behind the first one too.
    const second = pngFile("after-remount.png");
    fireEvent.paste(inputAgain, { clipboardData: clipboardData({ files: [second] }) });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store!.getState().sessions[0]?.pendingAttachments ?? []).toHaveLength(0);

    gate.resolve();
    const tray = await screen.findByLabelText("Pending attachments");
    await waitFor(() =>
      expect(store!.getState().sessions[0]?.pendingAttachments?.map((item) => item.name)).toEqual([
        "before-deck.png",
        "after-remount.png",
      ]),
    );
    await waitFor(() => expect(within(tray).getAllByText(/Ready/)).toHaveLength(2));
    expect(
      (screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("does not let retrying an earlier failed message clear the draft while a paste is pending", async () => {
    const { server, user, input } = await setup();
    stubAttachmentsFetch();
    server.config.failSend = true;
    await user.type(input, "Old text");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(
        store!.getState().sessions[0]?.messages.some((message) => message.delivery === "failed"),
      ).toBe(true),
    );
    const failed = store!
      .getState()
      .sessions[0]!.messages.find((message) => message.delivery === "failed")!;
    expect(sends(server)).toHaveLength(1);
    server.config.failSend = false;

    await user.clear(input);
    await user.type(input, "New draft");
    const gate = deferred<void>();
    const { itemFile, listedFile, itemRead } = slowWrappers("slow-retry.png", gate.promise);
    fireEvent.paste(input, {
      clipboardData: clipboardData({
        files: [listedFile],
        items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      }),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(itemRead).toHaveBeenCalledTimes(1);

    act(() => store!.retryMessage(store!.getState().sessions[0]!.id, failed.id));
    await act(async () => {
      await Promise.resolve();
    });
    expect(input.value).toBe("New draft");
    expect(sends(server)).toHaveLength(1);

    gate.resolve();
    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("slow-retry.png")).toBeTruthy();
    expect(input.value).toBe("New draft");
  });

  it("attaches a pasted image on the mobile layout as well", async () => {
    const { server, input } = await setup({ mobile: true });
    stubAttachmentsFetch();

    fireEvent.paste(input, {
      clipboardData: clipboardData({ files: [pngFile("mobile-paste.png")] }),
    });

    const tray = await screen.findByLabelText("Pending attachments");
    expect(within(tray).getByText("mobile-paste.png")).toBeTruthy();
    await waitFor(() => expect(within(tray).getByText(/Ready/)).toBeTruthy());
    expect(pasted(server)).toHaveLength(1);
    expect(pasted(server)[0]?.args[1]).toMatchObject({
      name: "mobile-paste.png",
      mimeType: "image/png",
      kind: "image",
    });
  });
});
