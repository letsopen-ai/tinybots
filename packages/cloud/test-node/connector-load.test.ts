import { describe, expect, it, vi } from "vitest";
import type { SqlDatabase } from "../src/hub/schema";
import { ConnectorRuntime, type ConnectorHub } from "../src/connectors/runtime";

function fakeSql(): SqlDatabase {
  return {
    exec() {
      return {
        toArray: () => [],
        one: () => ({}),
      };
    },
  } as unknown as SqlDatabase;
}

describe("ConnectorRuntime.prepareRunInput load resilience (#313)", () => {
  it("retries once when Hub fails transiently and returns all connectors without loadFailed", async () => {
    let calls = 0;
    const hub = {
      listConnectorToolsForBot: async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient DO hiccup");
        return [
          {
            connectorId: "conn_gh",
            connectorName: "GitHub",
            tools: [
              {
                name: "list_prs",
                description: "List pull requests",
                inputSchema: { type: "object", properties: {} },
                readonly: true,
                policy: "allow" as const,
              },
            ],
          },
        ];
      },
    } as unknown as ConnectorHub;

    const runtime = new ConnectorRuntime(
      "bot_1",
      { sql: fakeSql() } as never,
      hub,
    );
    const prepared = await runtime.prepareRunInput({
      runId: "run_1",
      sessionId: "sess_1",
      reservedToolNames: [],
      supportsImages: false,
      now: new Date(0),
    });

    expect(calls).toBe(2);
    expect(prepared.loadFailed).toBe(false);
    expect(prepared.modelToolNames).toContain("list_prs");
    expect(prepared.frozen.connectorNames).toEqual(["GitHub"]);
  });

  it("logs a warning and flags loadFailed when Hub keeps failing instead of silently returning empty", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hub = {
        listConnectorToolsForBot: async () => {
          throw new Error("hub unavailable");
        },
      } as unknown as ConnectorHub;
      const runtime = new ConnectorRuntime(
        "bot_1",
        { sql: fakeSql() } as never,
        hub,
      );
      const prepared = await runtime.prepareRunInput({
        runId: "run_2",
        sessionId: "sess_2",
        reservedToolNames: [],
        supportsImages: false,
        now: new Date(0),
      });

      expect(prepared.loadFailed).toBe(true);
      expect(prepared.modelToolNames).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "connector_tools_load_failed",
          botId: "bot_1",
          runId: "run_2",
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("reuses pre-fetched connectors without calling the Hub a second time", async () => {
    const listConnectorToolsForBot = vi.fn(async () => []);
    const hub = { listConnectorToolsForBot } as unknown as ConnectorHub;
    const runtime = new ConnectorRuntime(
      "bot_1",
      { sql: fakeSql() } as never,
      hub,
    );
    const prepared = await runtime.prepareRunInput({
      runId: "run_3",
      sessionId: "sess_3",
      reservedToolNames: [],
      supportsImages: false,
      now: new Date(0),
      connectors: [
        {
          connectorId: "conn_docs",
          connectorName: "Docs",
          tools: [
            {
              name: "search_docs",
              description: "Search docs",
              inputSchema: { type: "object", properties: {} },
              readonly: true,
              policy: "allow",
            },
          ],
        },
      ],
    });

    expect(listConnectorToolsForBot).not.toHaveBeenCalled();
    expect(prepared.loadFailed).toBe(false);
    expect(prepared.modelToolNames).toEqual(["search_docs"]);
  });
});
