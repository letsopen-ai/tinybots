import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiAttachment } from "@tinybots/protocol";
import App from "../src/App";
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
  localStorage.clear();
});

function stubAttachmentsFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/attachments/")) {
      if (url.includes("notes.txt")) {
        return Promise.resolve(new Response("hello notes", { status: 200 }));
      }
      return Promise.resolve(
        new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function setup(mobile = true) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("max-width: 800px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
  const { server, session } = serverWithBot();
  server.config.autoReply = false;
  store = createAppStore({ transport: server, storage: null });
  const user = userEvent.setup();
  const rendered = render(<App store={store} />);
  await screen.findByLabelText("Message");
  return { server, session, user, ...rendered };
}

function fileInput(container: HTMLElement, label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  expect(input).toBeTruthy();
  return input!;
}

function pngFile(name = "photo.png"): File {
  return new File([PNG_BYTES], name, { type: "image/png" });
}

function textFile(name = "notes.txt", text = "hello notes"): File {
  return new File([text], name, { type: "text/plain" });
}

async function setupQueuedAttachmentDraft() {
  const rendered = await setup();
  const { server, session, user, container } = rendered;
  stubAttachmentsFetch();
  await user.type(screen.getByLabelText("Message"), "Start");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(store!.getState().sessions[0]?.run).toBeTruthy());
  fireEvent.change(fileInput(container, "Choose images"), {
    target: { files: [pngFile()] },
  });
  await screen.findByText("photo.png");
  await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
  await user.type(screen.getByLabelText("Message"), "Queued note");
  return { ...rendered, server, session, user };
}

describe("mobile chat attachments", () => {
  it("hides attach controls on desktop and shows them on mobile", async () => {
    const desktop = await setup(false);
    expect(screen.queryByRole("button", { name: "Attach image" })).toBeNull();
    expect(screen.queryByLabelText("Choose images")).toBeNull();
    desktop.unmount();
    store?.destroy();
    store = null;
    await setup(true);
    expect(screen.getByRole("button", { name: "Attach image" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Attach file" })).toBeTruthy();
  });

  it("uploads a picked image, previews it, sends with text or alone, and renders it in the thread", async () => {
    const { server, session, user, container } = await setup();
    const fetchMock = stubAttachmentsFetch();
    const imageInput = fileInput(container, "Choose images");
    fireEvent.change(imageInput, { target: { files: [pngFile()] } });

    await screen.findByText("photo.png");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    const uploadCall = server.calls.find((call) => call.method === "uploadAttachment");
    expect(uploadCall?.args[1]).toMatchObject({
      sessionId: session.id,
      name: "photo.png",
      mimeType: "image/png",
      kind: "image",
    });
    expect((uploadCall?.args[1] as { data: string }).data.length).toBeGreaterThan(0);

    await user.type(screen.getByLabelText("Message"), "Look at this");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      const call = server.calls.filter((item) => item.method === "sendMessage").at(-1);
      expect(call?.args[2]).toMatchObject({
        text: "Look at this",
        attachmentIds: [expect.stringMatching(/^att_/)],
      });
    });
    await screen.findByText("Look at this");
    const open = await screen.findByRole("button", { name: "Open image: photo.png" });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/bots\/bot_1\/attachments\/att_/),
      expect.objectContaining({ credentials: "same-origin" }),
    );
    await user.click(open);
    const viewer = await screen.findByRole("dialog", { name: "photo.png" });
    expect(within(viewer).getByAltText("photo.png")).toBeTruthy();
    await user.click(within(viewer).getByRole("button", { name: "Close image" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Finish the run so the idle Send button returns.
    const runId = store!.getState().sessions[0]!.run!.id;
    server.completeReply("bot_1", session.id, runId, "Seen.");
    await waitFor(() => expect(store!.getState().sessions[0]?.run ?? null).toBeNull());

    // Attachment-only message: no text required.
    fireEvent.change(imageInput, { target: { files: [pngFile("second.png")] } });
    await screen.findByText("second.png");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      const calls = server.calls.filter((item) => item.method === "sendMessage");
      const last = calls.at(-1)?.args[2] as { text: string; attachmentIds: string[] };
      expect(last.text).toBe("");
      expect(last.attachmentIds).toHaveLength(1);
    });
  });

  it("validates dangerous files visibly, removes pending items, and keeps retry references on failure", async () => {
    const { server, user, container } = await setup();
    stubAttachmentsFetch();
    const fileInputEl = fileInput(container, "Choose files");

    const evil = new File(["<h1>hi</h1>"], "evil.html", { type: "text/html" });
    fireEvent.change(fileInputEl, { target: { files: [evil] } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/HTML, SVG, scripts/i);
    expect(server.calls.some((call) => call.method === "uploadAttachment")).toBe(false);

    fireEvent.change(fileInputEl, { target: { files: [textFile()] } });
    await screen.findByText("notes.txt");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Remove attachment: notes.txt" }));
    await waitFor(() => expect(screen.queryByText("notes.txt")).toBeNull());

    fireEvent.change(fileInput(container, "Choose images"), {
      target: { files: [pngFile()] },
    });
    await screen.findByText("photo.png");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());

    server.config.failSend = true;
    await user.type(screen.getByLabelText("Message"), "Keep this");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy());
    const failedEntry = screen.getByText("Keep this").closest(".entry") as HTMLElement;
    expect(within(failedEntry).getByRole("button", { name: "Open image: photo.png" })).toBeTruthy();
    expect(screen.getByLabelText("Message")).toHaveProperty("value", "");

    server.config.failSend = false;
    const uploadsBefore = server.calls.filter((call) => call.method === "uploadAttachment").length;
    await user.click(within(failedEntry).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      const sends = server.calls.filter((call) => call.method === "sendMessage");
      expect(sends).toHaveLength(2);
      const first = sends[0]?.args[2] as { clientId: string; attachmentIds: string[] };
      const second = sends[1]?.args[2] as { clientId: string; attachmentIds: string[] };
      expect(second.clientId).toBe(first.clientId);
      expect(second.attachmentIds).toEqual(first.attachmentIds);
    });
    expect(server.calls.filter((call) => call.method === "uploadAttachment")).toHaveLength(
      uploadsBefore,
    );
  });

  it("rejects unsupported image types visibly without uploading", async () => {
    const { server, container } = await setup();
    stubAttachmentsFetch();
    const heic = new File(["not really heic"], "photo.heic", { type: "image/heic" });
    fireEvent.change(fileInput(container, "Choose images"), {
      target: { files: [heic] },
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Only PNG, JPEG, WebP and GIF images are accepted\./,
    );
    expect(server.calls.some((call) => call.method === "uploadAttachment")).toBe(false);
    expect(screen.queryByText("photo.heic")).toBeNull();
  });

  it("wraps the pending tray for up to two attachments and scrolls for more", async () => {
    const { container } = await setup();
    stubAttachmentsFetch();
    const imageInput = fileInput(container, "Choose images");

    fireEvent.change(imageInput, { target: { files: [pngFile("one.png"), pngFile("two.png")] } });
    await screen.findByText("one.png");
    await screen.findByText("two.png");
    await waitFor(() => expect(screen.getAllByText(/Ready/)).toHaveLength(2));
    const tray = screen.getByLabelText("Pending attachments");
    expect(tray.classList.contains("wrap")).toBe(true);

    fireEvent.change(imageInput, { target: { files: [pngFile("three.png")] } });
    await screen.findByText("three.png");
    expect(tray.classList.contains("wrap")).toBe(false);
  });

  it("renders persisted sender files with authenticated download and queued attachments", async () => {
    const { server, session, user } = await setup();
    const fetchMock = stubAttachmentsFetch();
    const file: ApiAttachment = {
      id: "att_file_1",
      name: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      kind: "file",
      createdAt: 5,
    };
    const image: ApiAttachment = {
      id: "att_img_1",
      name: "photo.png",
      mimeType: "image/png",
      size: 70,
      kind: "image",
      width: 1,
      height: 1,
      createdAt: 6,
    };
    server.messages.set(session.id, [
      {
        id: "m_user_1",
        sessionId: session.id,
        role: "user",
        text: "Files",
        attachments: [file, image],
        createdAt: 7,
      },
    ]);
    // Trigger history reload on a fresh store after replacing messages.
    store?.destroy();
    store = createAppStore({ transport: server, storage: null });
    const { container } = render(<App store={store} />);
    await screen.findByText("Files");
    const download = await screen.findByRole("button", { name: "Download notes.txt" });
    await user.click(download);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/bots/bot_1/attachments/att_file_1",
        expect.objectContaining({ credentials: "same-origin" }),
      ),
    );
    await screen.findByRole("button", { name: "Open image: photo.png" });
    expect(container.querySelector(".messageAttachments")).toBeTruthy();
  });

  it("retries a stopped attachment-only run with reuseAttachmentMessageId and shows the optimistic attachment", async () => {
    const { server, session, user, container } = await setup();
    stubAttachmentsFetch();
    fireEvent.change(fileInput(container, "Choose images"), {
      target: { files: [pngFile()] },
    });
    await screen.findByText("photo.png");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1),
    );
    const firstBody = server.calls.find((call) => call.method === "sendMessage")!.args[2] as {
      clientId: string;
      attachmentIds: string[];
    };
    await waitFor(() => expect(store!.getState().sessions[0]?.run).toBeTruthy());
    server.unexpectedStop("bot_1", session.id);
    await screen.findByRole("button", { name: "Try again" });

    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(2),
    );
    const retryBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as Record<string, unknown>;
    expect(retryBody).toMatchObject({
      text: "",
      reuseAttachmentMessageId: firstBody.clientId,
    });
    expect(retryBody.clientId).not.toBe(firstBody.clientId);
    expect(retryBody).not.toHaveProperty("attachmentIds");
    const messages = store!.getState().sessions[0]!.messages;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      id: retryBody.clientId,
      text: "",
      delivery: "sending",
      attachments: [expect.objectContaining({ name: "photo.png" })],
    });
    expect(screen.getAllByRole("button", { name: "Open image: photo.png" }).length).toBe(2);

    release();
    server.config.sendWait = null;
    await waitFor(() => expect(store!.getState().sessions[0]?.run).toBeTruthy());
    const stored = server.messages.get(session.id) ?? [];
    expect(stored).toHaveLength(2);
    expect(stored[0]!.attachments?.map((item) => item.id)).toEqual(firstBody.attachmentIds);
    expect(stored[1]!.id).toBe(retryBody.clientId);
    expect(stored[1]!.attachments?.[0]?.id).not.toBe(firstBody.attachmentIds[0]);
  });

  it("keeps reuse retry behavior on a refused retry bubble", async () => {
    const { server, session, user, container } = await setup();
    stubAttachmentsFetch();
    fireEvent.change(fileInput(container, "Choose images"), {
      target: { files: [pngFile()] },
    });
    await screen.findByText("photo.png");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1),
    );
    const firstBody = server.calls.find((call) => call.method === "sendMessage")!.args[2] as {
      clientId: string;
      attachmentIds: string[];
    };
    await waitFor(() => expect(store!.getState().sessions[0]?.run).toBeTruthy());
    server.unexpectedStop("bot_1", session.id);
    await screen.findByRole("button", { name: "Try again" });

    server.config.nextBlocked = {
      reason: "bot_busy",
      message: "Busy right now.",
      recovery: "Wait",
      nothingRan: true,
    };
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Retry" });
    const sends = server.calls.filter((call) => call.method === "sendMessage");
    expect(sends).toHaveLength(2);
    const refusedBody = sends[1]!.args[2] as Record<string, unknown>;
    expect(refusedBody).toMatchObject({
      text: "",
      reuseAttachmentMessageId: firstBody.clientId,
    });
    expect(refusedBody.clientId).not.toBe(firstBody.clientId);
    expect(refusedBody).not.toHaveProperty("attachmentIds");
    const failed = store!.getState().sessions[0]!.messages[1]!;
    expect(failed).toMatchObject({
      id: refusedBody.clientId,
      delivery: "failed",
      deliveryError: "Busy right now.",
      attachments: [expect.objectContaining({ name: "photo.png" })],
    });
    expect(screen.getAllByRole("button", { name: "Open image: photo.png" }).length).toBe(2);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(3),
    );
    const retriedBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as Record<string, unknown>;
    expect(retriedBody).toMatchObject({
      clientId: refusedBody.clientId,
      text: "",
      reuseAttachmentMessageId: firstBody.clientId,
    });
    expect(retriedBody).not.toHaveProperty("attachmentIds");
    await waitFor(() => expect(store!.getState().sessions[0]?.run).toBeTruthy());
    const stored = server.messages.get(session.id) ?? [];
    expect(stored).toHaveLength(2);
    expect(stored[0]!.attachments?.[0]?.id).toBe(firstBody.attachmentIds[0]);
    expect(stored[1]!.attachments?.[0]?.id).not.toBe(firstBody.attachmentIds[0]);
  });

  it("reuses the original client id when resubmitting an unchanged queued send after a lost response", async () => {
    const { server, session } = await setupQueuedAttachmentDraft();
    server.config.loseNextSendResponse = true;
    const callsBefore = server.calls.filter((call) => call.method === "sendMessage").length;
    store!.sendMessage("Queued note", session.id, "queue");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(
        callsBefore + 1,
      ),
    );
    const firstBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { clientId: string; attachmentIds: string[]; mode: string };
    expect(firstBody.mode).toBe("queue");
    expect(firstBody.attachmentIds).toHaveLength(1);

    await waitFor(() => expect(store!.getState().toast).toBeTruthy());
    expect(store!.getState().sessions[0]!.draft).toBe("Queued note");
    expect(screen.getByLabelText("Message")).toHaveProperty("value", "Queued note");
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeTruthy());
    expect(store!.getState().sessions[0]!.queuedMessages ?? []).toHaveLength(0);
    expect(
      store!.getState().sessions[0]!.pendingAttachments?.[0]?.attachment?.id,
    ).toBe(firstBody.attachmentIds[0]);

    store!.sendMessage("Queued note", session.id, "queue");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(
        callsBefore + 2,
      ),
    );
    const secondBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { clientId: string; attachmentIds: string[]; mode: string };
    expect(secondBody.clientId).toBe(firstBody.clientId);
    expect(secondBody.attachmentIds).toEqual(firstBody.attachmentIds);
    await waitFor(() => expect(store!.getState().sessions[0]?.queuedMessages).toHaveLength(1));
    expect(store!.getState().sessions[0]!.queuedMessages![0]!.id).toBe(firstBody.clientId);
    expect(server.queuedMessages.get(session.id) ?? []).toHaveLength(1);
  });

  it("uses a new client id when the restored queued draft is edited", async () => {
    const { server, session } = await setupQueuedAttachmentDraft();
    server.config.loseNextSendResponse = true;
    const callsBefore = server.calls.filter((call) => call.method === "sendMessage").length;
    store!.sendMessage("Queued note", session.id, "queue");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(
        callsBefore + 1,
      ),
    );
    const firstBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { clientId: string; attachmentIds: string[] };
    await waitFor(() => expect(store!.getState().sessions[0]!.draft).toBe("Queued note"));

    store!.setDraft(session.id, "Edited note");
    store!.sendMessage("Edited note", session.id, "queue");
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(
        callsBefore + 2,
      ),
    );
    const secondBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { clientId: string; attachmentIds: string[] };
    expect(secondBody.clientId).not.toBe(firstBody.clientId);
    expect(secondBody.attachmentIds).toEqual(firstBody.attachmentIds);
  });

  it("keeps attachments on optimistic and stored bubbles when interrupt-all flushes the queue", async () => {
    const { server, session } = await setupQueuedAttachmentDraft();
    store!.sendMessage("Queued note", session.id, "queue");
    await waitFor(() => expect(store!.getState().sessions[0]?.queuedMessages).toHaveLength(1));
    const queued = store!.getState().sessions[0]!.queuedMessages![0]!;
    expect(queued.attachments?.map((item) => item.name)).toEqual(["photo.png"]);

    store!.interruptQueuedMessages(session.id);
    const optimistic = store!.getState().sessions[0]!.messages.find((item) => item.id === queued.id);
    expect(optimistic?.delivery).toBe("sending");
    expect(optimistic?.attachments?.map((item) => item.name)).toEqual(["photo.png"]);

    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "interruptQueuedMessages")).toBe(true),
    );
    await waitFor(() => {
      const current = store!.getState().sessions[0]!;
      expect(current.queuedMessages ?? []).toEqual([]);
      const stored = current.messages.find((item) => item.id === queued.id);
      expect(stored?.delivery).toBeUndefined();
      expect(stored?.attachments?.map((item) => item.name)).toEqual(["photo.png"]);
    });
  });
});
