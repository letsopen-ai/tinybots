import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { serverWithBots } from "./secret-fixtures";

vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/browser")>()),
  browserSupportsWebAuthn: vi.fn(() => true),
  startAuthentication: vi.fn(async () => ({ id: "credential-id" })),
}));

let store: AppStore | null = null;

afterEach(() => {
  store?.destroy();
  store = null;
  localStorage.clear();
});

const tool = (name: string, readonly: boolean) => ({
  name,
  description: `${name} docs`,
  inputSchema: { type: "object", properties: {} },
  readonly,
});

async function open(server: ReturnType<typeof serverWithBots>) {
  const stored = new Map<string, string>();
  store = createAppStore({
    transport: server,
    storage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  });
  render(<App store={store} />);
  await screen.findByText("Summarise my open issues every morning.");
  return userEvent.setup();
}

async function connectorScreen(enabled: boolean) {
  const server = serverWithBots();
  const { connector } = await server.createConnector({
    name: "Docs",
    url: "https://docs.example.com/mcp",
    authKind: "none",
  });
  const saved = server.connectors.find((entry) => entry.id === connector.id)!;
  saved.status = "ready";
  saved.tools = [tool("read_a", true), tool("read_b", true), tool("write_x", false)];
  saved.toolNotes = { leftOut: 12, withoutInputs: 1 };
  const setting = saved.bots.find((entry) => entry.botId === "bot_1")!;
  setting.enabled = enabled;
  setting.tools = { read_b: "off" };
  const user = await open(server);
  act(() => {
    store!.openAppSettings("connectors");
    store!.openScreen({ name: "connector", connectorId: connector.id });
  });
  const dialog = await screen.findByRole("dialog", { name: "Docs" });
  return { server, user, dialog, id: connector.id };
}

describe("read-only tools", () => {
  it("names the tools before the switch, and sends them with it", async () => {
    const { server, user, dialog, id } = await connectorScreen(false);
    expect(within(dialog).getAllByText(/use 1 read-only tool without asking: read_a\./)).toHaveLength(1);
    await user.click(within(dialog).getByRole("switch", { name: /Enable Docs for Sunny/ }));
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "setConnectorBotEnabled")?.args).toEqual([
        id,
        "bot_1",
        true,
        ["read_a"],
      ]),
    );
  });

  it("allows them with one button on a connector that is already on", async () => {
    const { server, user, dialog, id } = await connectorScreen(true);
    await user.click(within(dialog).getByRole("button", { name: "Allow all read-only tools" }));
    await waitFor(() =>
      expect(server.calls.find((call) => call.method === "allowConnectorReadTools")?.args).toEqual([
        id,
        "bot_1",
        ["read_a"],
      ]),
    );
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Allow all read-only tools" })).toBeNull(),
    );
  });

  it("says what was left out of the tool list", async () => {
    const { dialog } = await connectorScreen(true);
    expect(within(dialog).getByText(/12 or more tools were left out\. 1 tool is listed without inputs/)).toBeTruthy();
  });
});

describe("model size", () => {
  it("saves the sizes of a connection, and says when a value is wrong", async () => {
    const server = serverWithBots();
    const user = await open(server);
    act(() => {
      store!.openAppSettings("providers");
      store!.openScreen({ name: "cloud", connectionId: "gateway" });
    });
    await user.click(await screen.findByText("Model size"));
    const context = screen.getByLabelText("Context in tokens");
    await user.type(context, "lots");
    await user.click(screen.getByRole("button", { name: "Save model size" }));
    expect(screen.getByRole("alert").textContent).toMatch(/Context must be a whole number/);
    expect(server.calls.some((call) => call.method === "saveModelWindow")).toBe(false);
    await user.clear(context);
    await user.type(context, "256,000");
    await user.type(screen.getByLabelText("Longest reply in tokens"), "32000");
    await user.click(screen.getByRole("button", { name: "Save model size" }));
    expect(await screen.findByText("Model size saved.")).toBeTruthy();
    expect(server.calls.find((call) => call.method === "saveModelWindow")?.args[1]).toEqual({
      contextWindow: 256_000,
      maxTokens: 32_000,
    });
  });
});
