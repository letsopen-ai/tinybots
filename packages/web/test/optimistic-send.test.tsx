import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { serverWithBot } from "./fake-live";

let store: AppStore;

afterEach(() => {
  store.destroy();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function setup(mobile = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("max-width: 800px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
  const { server } = serverWithBot();
  server.config.autoReply = false;
  store = createAppStore({ transport: server, storage: null });
  const user = userEvent.setup();
  render(<App store={store} />);
  const input = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
  const thread = within(screen.getByRole("log"));
  return { server, user, input, thread };
}

describe.each(["desktop", "mobile"])("%s message delivery", (viewport) => {
  it("shows a Sending… spinner below the last bubble until the Hub accepts it", async () => {
    const { server, user, input, thread } = await setup(viewport === "mobile");
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.type(input, "Ship today{Enter}");
    const bubble = thread.getByText("Ship today");
    expect(bubble.matches(".mine .bubble")).toBe(true);
    expect(bubble).toBe(Array.from(screen.getByRole("log").querySelectorAll(".bubble")).at(-1));
    const entry = bubble.closest(".entry") as HTMLElement;
    const meta = entry.querySelector(".messageMeta.sending") as HTMLElement;
    expect(meta).toBeTruthy();
    expect(meta.previousElementSibling).toBe(bubble);
    expect(within(meta).getByText("Sending…")).toBeTruthy();
    expect(meta.querySelector("svg.metaSpin")).toBeTruthy();
    expect(within(bubble).queryByText("Sending…")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(thread.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(input.value).toBe("");

    await act(async () => release());
    expect(thread.getAllByText("Ship today")).toEqual([bubble]);
    expect(entry.querySelector(".messageMeta")).toBeNull();
    expect(thread.queryByText("Sending…")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("puts the failure reason, Retry and Delete below the bubble and retries in place", async () => {
    const { server, user, input, thread } = await setup(viewport === "mobile");
    server.config.failSend = true;
    await user.type(input, "Keep this{Enter}");
    const bubble = thread.getByText("Keep this");
    const entry = bubble.closest(".entry") as HTMLElement;
    let meta = entry.querySelector(".messageMeta.failed") as HTMLElement;
    expect(meta).toBeTruthy();
    expect(meta.previousElementSibling).toBe(bubble);
    expect(within(bubble).queryByText(/Network error/)).toBeNull();
    expect(within(bubble).queryByRole("button")).toBeNull();
    const reason = within(meta).getByText(/Network error/);
    expect(reason.closest(".metaStatus")?.querySelector("svg")).toBeTruthy();
    expect(within(meta).getByRole("button", { name: "Retry" }).querySelector("svg")).toBeTruthy();
    expect(within(meta).getByRole("button", { name: "Delete" }).querySelector("svg")).toBeTruthy();
    expect(input.value).toBe("");
    expect(input.disabled).toBe(false);
    await user.type(input, "Next draft");

    server.config.failSend = false;
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(within(meta).getByRole("button", { name: "Retry" }));
    const calls = server.calls.filter((call) => call.method === "sendMessage");
    expect(calls).toHaveLength(2);
    const { clientId } = calls[0]!.args[2] as { clientId: string };
    expect(clientId).toBeTruthy();
    expect(calls[1]!.args[2]).toMatchObject({ text: "Keep this", clientId });
    meta = entry.querySelector(".messageMeta.sending") as HTMLElement;
    expect(meta).toBeTruthy();
    expect(within(meta).getByText("Sending…")).toBeTruthy();
    expect(entry.querySelector(".messageMeta.failed")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(thread.queryByRole("button", { name: "Delete" })).toBeNull();
    await act(async () => release());
    expect(thread.getAllByText("Keep this")).toEqual([bubble]);
    expect(entry.querySelector(".messageMeta")).toBeNull();
    expect(thread.queryByText("Sending…")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(input.value).toBe("Next draft");
  });
});

it("deletes a failed local bubble without calling the Hub", async () => {
  const { server, user, input, thread } = await setup();
  server.config.failSend = true;
  await user.type(input, "Remove me{Enter}");
  const bubble = thread.getByText("Remove me");
  const entry = bubble.closest(".entry") as HTMLElement;
  const meta = entry.querySelector(".messageMeta.failed") as HTMLElement;
  await user.click(within(meta).getByRole("button", { name: "Delete" }));
  expect(thread.queryByText("Remove me")).toBeNull();
  expect(thread.queryByText(/Network error/)).toBeNull();
  expect(entry.isConnected).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
  expect(input.disabled).toBe(false);
});

it("allows a new send alongside a failed message", async () => {
  const { server, user, input, thread } = await setup();
  server.config.failSend = true;
  await user.type(input, "First{Enter}");
  server.config.failSend = false;
  await user.type(input, "Second{Enter}");
  await waitFor(() => expect(thread.queryByText("Sending…")).toBeNull());
  const first = thread.getByText("First").closest(".entry") as HTMLElement;
  expect(within(first).getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(thread.getByText("Second")).toBeTruthy();
});

it("keeps the refusal reason and actions below the bubble and retains the model recovery action", async () => {
  const { server, user, input, thread } = await setup();
  server.config.nextBlocked = {
    reason: "chatgpt_expired",
    message: "Your ChatGPT connection expired.",
    recovery: "Open Model",
    nothingRan: true,
  };
  await user.type(input, "Blocked request{Enter}");
  const bubble = thread.getByText("Blocked request");
  const entry = bubble.closest(".entry") as HTMLElement;
  const meta = entry.querySelector(".messageMeta.failed") as HTMLElement;
  expect(within(bubble).queryByText(/expired/)).toBeNull();
  expect(within(meta).getByText("Your ChatGPT connection expired.")).toBeTruthy();
  expect(within(meta).getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(within(meta).getByRole("button", { name: "Delete" })).toBeTruthy();
  expect(input.value).toBe("");
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Nothing ran");
  expect(within(alert).getByRole("button", { name: /Open Model/ })).toBeTruthy();
});

describe.each(["rich", "blocks"])("reply clicks on a %s card", (kind) => {
  const spec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Folder" }, children: ["go"] },
      go: {
        type: "ActionButton",
        props: { label: "Open folder" },
        children: [],
        on: { press: { action: "REPLY_ACTION", params: { message: "Open my project folder" } } },
      },
    },
  };

  async function clickSetup() {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set(session.id, [
      {
        id: "reply_1",
        sessionId: session.id,
        role: "assistant",
        text: "",
        ...(kind === "rich"
          ? { rich: spec }
          : { blocks: [{ id: "b1", type: "ui" as const, spec }] }),
        createdAt: 1,
      },
    ]);
    store = createAppStore({ transport: server, storage: null });
    const user = userEvent.setup();
    render(<App store={store} />);
    const button = await screen.findByRole("button", { name: /^Open folder/ });
    return {
      server,
      user,
      button,
      mine: () => Array.from(document.querySelectorAll<HTMLElement>(".entry.mine")),
      clicks: () => server.calls.filter((call) => call.method === "clickReply"),
    };
  }

  it("shows Sending… at once and ignores a second click", async () => {
    const { server, user, button, mine, clicks } = await clickSetup();
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(button);
    await user.click(button);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]!.querySelector(".bubble")?.textContent).toBe("Open my project folder");
    expect(within(mine()[0]!).getByText("Sending…")).toBeTruthy();
    expect(clicks()).toHaveLength(1);

    await act(async () => release());
    await waitFor(() => expect(mine()[0]!.querySelector(".messageMeta")).toBeNull());
    expect(mine()).toHaveLength(1);
    expect(server.activeRuns.size).toBe(1);
  });

  it("offers Retry, which repeats the click, and Delete", async () => {
    const { server, user, button, mine, clicks } = await clickSetup();
    server.config.failSend = true;
    await user.click(button);
    await waitFor(() => expect(mine()[0]?.textContent).toContain("Network error"));
    await user.click(within(mine()[0]!).getByRole("button", { name: "Delete" }));
    expect(mine()).toHaveLength(0);

    await user.click(button);
    await waitFor(() => expect(mine()[0]?.textContent).toContain("Network error"));
    server.config.failSend = false;
    await user.click(within(mine()[0]!).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mine()[0]!.querySelector(".messageMeta")).toBeNull());
    expect(mine()).toHaveLength(1);
    const [, failed, retried] = clicks();
    expect(failed!.args.slice(2, 6)).toEqual(["reply_1", "go", kind === "rich" ? null : "b1", null]);
    expect(failed!.args[6]).toBeTruthy();
    expect(retried!.args).toEqual(failed!.args);
    // The fake delivers each click through its own sendMessage; none is extra.
    expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(3);
  });
});
