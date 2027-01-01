import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { COARSE_POINTER_QUERY } from "../src/lib/useMediaQuery";
import { serverWithBot } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function stubMedia({ mobile = false, coarse = false }: { mobile?: boolean; coarse?: boolean }) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    // Use the literal queries so the test independently pins the detection.
    matches: query === "(max-width: 800px)" ? mobile : query === "(pointer: coarse)" ? coarse : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

async function setup(options: { mobile?: boolean; coarse?: boolean } = {}) {
  stubMedia(options);
  const { server, session } = serverWithBot();
  server.config.autoReply = false;
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  const rendered = render(<App store={store} />);
  const input = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
  return { server, session, store, user, input, ...rendered };
}

function sends(server: ReturnType<typeof serverWithBot>["server"]) {
  return server.calls.filter((call) => call.method === "sendMessage");
}

function sessionState(store: AppStore, id: string) {
  return store.getState().sessions.find((item) => item.id === id)!;
}

describe("composer Enter behavior by primary pointer", () => {
  it("detects touch by a coarse primary pointer", () => {
    expect(COARSE_POINTER_QUERY).toBe("(pointer: coarse)");
  });

  it("inserts a newline instead of sending on a touch layout", async () => {
    const { server, store, user, input } = await setup({ mobile: true, coarse: true });

    await user.type(input, "First line{Enter}Second line");

    expect(input.value).toBe("First line\nSecond line");
    expect(sessionState(store, "sess_1").draft).toBe("First line\nSecond line");
    expect(sends(server)).toHaveLength(0);
  });

  it("sends a multiline draft as one message from the explicit Send button on touch", async () => {
    const { server, user, input } = await setup({ mobile: true, coarse: true });

    await user.type(input, "First line{Enter}Second line{Enter}Third line");
    expect(input.value).toBe("First line\nSecond line\nThird line");
    expect(sends(server)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({
      text: "First line\nSecond line\nThird line",
    });
  });

  it("inserts a newline and does not queue while working on touch, but the Queue button sends multiline text once", async () => {
    const { server, store, user, input } = await setup({ mobile: true, coarse: true });

    await user.type(input, "Start the task");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store, "sess_1").run).toBeTruthy());
    expect(sends(server)).toHaveLength(1);

    await user.type(input, "Queued line one{Enter}Queued line two");
    expect(input.value).toBe("Queued line one\nQueued line two");
    expect(sessionState(store, "sess_1").queuedMessages ?? []).toEqual([]);
    expect(sends(server)).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Queue message" }));

    await waitFor(() => expect(sends(server)).toHaveLength(2));
    expect(sends(server)[1]?.args[2]).toMatchObject({
      text: "Queued line one\nQueued line two",
      mode: "queue",
    });
    await waitFor(() =>
      expect(sessionState(store, "sess_1").queuedMessages?.map((item) => item.text)).toEqual([
        "Queued line one\nQueued line two",
      ]),
    );
  });

  it("keeps Enter-to-send on a narrow viewport with a fine primary pointer", async () => {
    const { server, user, input } = await setup({ mobile: true, coarse: false });
    expect(screen.getByRole("button", { name: "Add attachment" })).toBeTruthy();

    await user.type(input, "Narrow desktop{Enter}");

    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({ text: "Narrow desktop" });
  });

  it("inserts a newline on a wide viewport with a coarse primary pointer", async () => {
    const { server, user, input } = await setup({ mobile: false, coarse: true });
    expect(screen.getByRole("button", { name: "Add attachment" })).toBeTruthy();

    await user.type(input, "Wide touch{Enter}next line");

    expect(input.value).toBe("Wide touch\nnext line");
    expect(sends(server)).toHaveLength(0);
  });

  it("keeps Enter-to-send on desktop", async () => {
    const { server, user, input } = await setup();

    await user.type(input, "Desktop message{Enter}");

    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({ text: "Desktop message" });
    expect(input.value).toBe("");
  });

  it("keeps Shift+Enter as a newline on desktop", async () => {
    const { server, user, input } = await setup();

    await user.type(input, "First line{Shift>}{Enter}{/Shift}Second line");

    expect(input.value).toBe("First line\nSecond line");
    expect(sends(server)).toHaveLength(0);
  });

  it("keeps Enter-to-queue while working on desktop", async () => {
    const { server, store, user, input } = await setup();

    await user.type(input, "Start");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store, "sess_1").run).toBeTruthy());

    await user.type(input, "Queued follow-up{Enter}");

    await waitFor(() => expect(sends(server)).toHaveLength(2));
    expect(sends(server)[1]?.args[2]).toMatchObject({
      text: "Queued follow-up",
      mode: "queue",
    });
  });

  it("never submits while an IME composition is active on desktop", async () => {
    const { server, user, input } = await setup();
    await user.type(input, "Compose");

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sends(server)).toHaveLength(0);

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(sends(server)).toHaveLength(0);

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(sends(server)).toHaveLength(0);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({ text: "Compose" });
  });

  it("applies the same touch Enter behavior in Deck's shared composer", async () => {
    const { server, store, user } = await setup({ coarse: true });
    act(() => store.openDeck("bot_1"));
    const input = (await screen.findByLabelText(
      "Message Sunny in a new chat",
    )) as HTMLTextAreaElement;
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(screen.queryByRole("button", { name: "Add attachment" })).toBeNull();

    await user.type(input, "Deck line one{Enter}Deck line two");
    expect(input.value).toBe("Deck line one\nDeck line two");
    expect(sends(server)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sends(server)).toHaveLength(1));
    expect(sends(server)[0]?.args[2]).toMatchObject({
      text: "Deck line one\nDeck line two",
    });
  });
});
