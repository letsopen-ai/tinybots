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
  it("shows Sending… inside the last bubble until the Hub accepts it", async () => {
    const { server, user, input, thread } = await setup(viewport === "mobile");
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.type(input, "Ship today{Enter}");
    const bubble = thread.getByText("Ship today");
    expect(bubble.matches(".mine .bubble")).toBe(true);
    expect(bubble).toBe(Array.from(screen.getByRole("log").querySelectorAll(".bubble")).at(-1));
    expect(within(bubble).getByText("Sending…")).toBeTruthy();
    expect(input.value).toBe("");

    await act(async () => release());
    expect(thread.getAllByText("Ship today")).toEqual([bubble]);
    expect(thread.queryByText("Sending…")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("retries the failed bubble in place with its original client id", async () => {
    const { server, user, input, thread } = await setup(viewport === "mobile");
    server.config.failSend = true;
    await user.type(input, "Keep this{Enter}");
    const bubble = thread.getByText("Keep this");
    expect(within(bubble).getByText(/Network error/)).toBeTruthy();
    expect(input.value).toBe("");
    expect(input.disabled).toBe(false);
    await user.type(input, "Next draft");

    server.config.failSend = false;
    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(within(bubble).getByRole("button", { name: "Retry" }));
    const calls = server.calls.filter((call) => call.method === "sendMessage");
    expect(calls).toHaveLength(2);
    const { clientId } = calls[0]!.args[2] as { clientId: string };
    expect(clientId).toBeTruthy();
    expect(calls[1]!.args[2]).toMatchObject({ text: "Keep this", clientId });
    expect(within(bubble).getByText("Sending…")).toBeTruthy();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => release());
    expect(thread.getAllByText("Keep this")).toEqual([bubble]);
    expect(thread.queryByText("Sending…")).toBeNull();
    expect(thread.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(input.value).toBe("Next draft");
  });
});

it("allows a new send alongside a failed message", async () => {
  const { server, user, input, thread } = await setup();
  server.config.failSend = true;
  await user.type(input, "First{Enter}");
  server.config.failSend = false;
  await user.type(input, "Second{Enter}");
  await waitFor(() => expect(thread.queryByText("Sending…")).toBeNull());
  expect(within(thread.getByText("First")).getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(thread.getByText("Second")).toBeTruthy();
});

it("shows the refusal on the bubble and retains the model recovery action", async () => {
  const { server, user, input, thread } = await setup();
  server.config.nextBlocked = {
    reason: "chatgpt_expired",
    message: "Your ChatGPT connection expired.",
    recovery: "Open Model",
    nothingRan: true,
  };
  await user.type(input, "Blocked request{Enter}");
  const bubble = within(thread.getByText("Blocked request"));
  expect(bubble.getByText("Your ChatGPT connection expired.")).toBeTruthy();
  expect(bubble.getByRole("button", { name: "Retry" })).toBeTruthy();
  expect(input.value).toBe("");
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Nothing ran");
  expect(within(alert).getByRole("button", { name: /Open Model/ })).toBeTruthy();
});
