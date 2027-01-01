import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseFrameJson,
  serializeFrame,
  type Frame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import { base64UrlEncode } from "../src/machines/crypto";
import { addActiveMachine, hubStub } from "./helpers";

const MIN = 60_000;

const tool = (name: string, kind: ToolDescriptor["kind"]): ToolDescriptor => ({
  def: { name, inputSchema: { type: "object" } },
  kind,
  readonly: false,
});
const TOOLS = [tool("agent_antigravity", "agent"), tool("run_command", "run")];

const sockets: WebSocket[] = [];
afterEach(() => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }
});

interface Node {
  ws: WebSocket;
  frames: Frame[];
  send(frame: Frame): void;
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not met in time");
}

async function frame<T extends Frame["t"]>(
  node: Node,
  type: T,
): Promise<Extract<Frame, { t: T }>> {
  for (let i = 0; i < 200; i += 1) {
    const found = node.frames.find((candidate) => candidate.t === type);
    if (found) return found as Extract<Frame, { t: T }>;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${type} frame`);
}

async function setup(name: string, headers: Record<string, string>) {
  const botId = `bot_${name}`;
  const hub = hubStub("hub");
  const machineId = `m_${name}`;
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer;
  await addActiveMachine(hub, {
    id: machineId,
    name: `laptop-${name}`,
    pubkey: base64UrlEncode(new Uint8Array(raw)),
    createdAt: Date.now(),
  });
  await hub.createBot({ id: botId, name: "Pip" });

  const response = await hub.fetch(
    new Request("https://hub.test/ws/node", { headers: { upgrade: "websocket", ...headers } }),
  );
  const ws = response.webSocket!;
  ws.accept();
  sockets.push(ws);
  const node: Node = { ws, frames: [], send: (f) => ws.send(serializeFrame(f)) };
  ws.addEventListener("message", (event) => {
    node.frames.push(parseFrameJson(String(event.data)));
  });
  node.send({ t: "hello", m: machineId, hub_id: "hub_main", platform: "macos", node_version: "0.1.0" });
  const { nonce } = await frame(node, "challenge");
  const signature = await crypto.subtle.sign(
    "Ed25519",
    keys.privateKey,
    new TextEncoder().encode(`${nonce}${machineId}hub_main`),
  );
  node.send({ t: "auth", sig: base64UrlEncode(new Uint8Array(signature)) });
  node.send({ t: "status", m: machineId, paused: false, tools_hash: "sha256:x", tools: TOOLS });
  const features = await frame(node, "hub_features");
  return { hub, node, features, botId, machineId };
}

function botObject(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

async function seedAgentCall(botId: string, callId: string, runId = "run_1", sessionId = "sess_1") {
  const stub = botObject(botId);
  await (stub as unknown as { listAgentActivity(botId: string): Promise<unknown[]> }).listAgentActivity(
    botId,
  );
  await runInDurableObject(stub as never, async (_instance, state) => {
    const now = Date.now();
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO bot_sessions (hub_id, pi_id, title, created_at, last_used_at) VALUES (?, ?, 'Chat', ?, ?)",
      sessionId,
      `pi_${sessionId}`,
      now,
      now,
    );
    state.storage.sql.exec(
      `INSERT OR REPLACE INTO bot_runs
         (id, bot_id, session_id, session_title, operation_id, status, paused, started_at, updated_at,
          usage_before_json, usage_per_conversation, connection_id, connection_kind, model_id, timezone, origin)
       VALUES (?, ?, ?, 'Chat', 'op_1', 'running', 0, ?, ?, '{}', 0, 'conn_1', 'gateway', 'model_1', 'UTC', 'chat')`,
      runId,
      botId,
      sessionId,
      now,
      now,
    );
    state.storage.sql.exec(
      "INSERT INTO bot_tool_calls (run_id, call_id, tool_name, status, created_at) VALUES (?, ?, 'agent_antigravity', 'started', ?)",
      runId,
      callId,
      now,
    );
  });
}

describe("ACP agent activity frames", () => {
  it("advertises agent_acp only to nodes with the capability and routes call_event to the Bot DO once", async () => {
    const { hub, node, features, botId, machineId } = await setup("cap", {
      "x-tinybots-node-caps": "keep-calls,agent-acp",
    });
    expect(features.agent_acp).toBe(true);
    await seedAgentCall(botId, "call_1");
    const dispatched = await hub.dispatchMachineCall({
      machineId,
      botId,
      origin: "chat",
      callId: "call_1",
      tool: "agent_antigravity",
      arguments: { task: "x", cwd: "/tmp" },
      deadlineMs: 45 * MIN,
    });
    expect(dispatched.ok).toBe(true);

    const event = {
      t: "call_event" as const,
      m: machineId,
      id: "call_1",
      seq: 7,
      ts: 1234,
      event: {
        kind: "started" as const,
        runtime: "acp" as const,
        agent: "antigravity" as const,
        can_steer: false,
        can_permission: true,
      },
    };
    node.send(event);
    node.send(event); // duplicate replay is idempotent
    const stub = botObject(botId) as unknown as {
      listEvents(
        botId: string,
        after?: number,
      ): Promise<Array<{ seq: number; type: string; callId?: string }>>;
      listAgentActivity(botId: string): Promise<Array<{ callId: string; events: unknown[] }>>;
    };
    await until(async () =>
      (await stub.listEvents(botId, 0)).some(
        (e) => e.type === "agent.activity" && e.callId === "call_1",
      ),
    );
    const eventRows = (await stub.listEvents(botId, 0)).filter((e) => e.type === "agent.activity");
    expect(eventRows).toHaveLength(1);
    // Top-level event seq stays the Bot DO stream cursor, separate from the call activity seq.
    expect((eventRows[0] as unknown as { activitySeq: number }).activitySeq).toBe(7);
    expect(eventRows[0]!.seq).not.toBe(7);
    const activity = await stub.listAgentActivity(botId);
    expect(activity).toHaveLength(1);
    expect(activity[0]!.callId).toBe("call_1");
    expect(activity[0]!.events).toHaveLength(1);
  });

  it("does not advertise or accept ACP activity for nodes without the capability", async () => {
    const { node, features, botId, machineId } = await setup("nocap", { "x-tinybots-node-caps": "keep-calls" });
    expect(features.agent_acp).toBeUndefined();
    node.send({
      t: "call_event",
      m: machineId,
      id: "call_1",
      seq: 1,
      ts: 1,
      event: { kind: "status", state: "running" },
    });
    const stub = botObject(botId) as unknown as {
      listAgentActivity(botId: string): Promise<Array<{ callId: string }>>;
    };
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await stub.listAgentActivity(botId)).toEqual([]);
  });

  it("drops late activity for a deleted chat", async () => {
    const { botId, machineId } = await setup("late", { "x-tinybots-node-caps": "keep-calls,agent-acp" });
    await seedAgentCall(botId, "call_late");
    const stub = botObject(botId) as unknown as {
      recordAgentEvent(machineId: string, frame: unknown): Promise<{ ok: boolean }>;
      deleteSession(botId: string, sessionId: string): Promise<void>;
      listAgentActivity(botId: string): Promise<Array<{ callId: string }>>;
      listEvents(botId: string, after?: number): Promise<Array<{ type: string }>>;
    };
    const event = (seq: number, state: string) => ({
      t: "call_event",
      m: machineId,
      id: "call_late",
      seq,
      ts: seq,
      event: { kind: "status", state },
    });
    expect((await stub.recordAgentEvent(machineId, event(1, "running"))).ok).toBe(true);
    expect(await stub.listAgentActivity(botId)).toHaveLength(1);

    await stub.deleteSession(botId, "sess_1");
    expect((await stub.recordAgentEvent(machineId, event(2, "cancelled"))).ok).toBe(false);
    expect(await stub.listAgentActivity(botId)).toEqual([]);
    const events = await stub.listEvents(botId, 0);
    expect(events.filter((e) => e.type === "agent.activity")).toEqual([]);
  });

  it("sends narrow call_control actions to the owning computer", async () => {
    const { hub, node, botId, machineId } = await setup("control", {
      "x-tinybots-node-caps": "keep-calls,agent-acp",
    });
    await seedAgentCall(botId, "call_2");
    const dispatcher = await hub.dispatchMachineCall({
      machineId,
      botId,
      origin: "chat",
      callId: "call_2",
      tool: "agent_antigravity",
      arguments: { task: "x", cwd: "/tmp" },
      deadlineMs: 45 * MIN,
    });
    if (!dispatcher.ok) console.log("DISPATCH RESULT", JSON.stringify(dispatcher));
    expect(dispatcher.ok).toBe(true);
    node.send({
      t: "call_event",
      m: machineId,
      id: "call_2",
      seq: 1,
      ts: 1,
      event: {
        kind: "started",
        runtime: "acp",
        agent: "antigravity",
        can_steer: false,
        can_permission: true,
      },
    });
    const stub = botObject(botId) as unknown as {
      listAgentActivity(botId: string): Promise<Array<{ callId: string }>>;
      agentControl(
        botId: string,
        callId: string,
        action:
          | { type: "cancel" }
          | { type: "steer"; text: string }
          | { type: "permission_decision"; approval_id: string; decision: "allow" | "deny" },
      ): Promise<{ ok: boolean; error?: string }>;
    };
    await until(async () => (await stub.listAgentActivity(botId)).length === 1);

    const steer = await stub.agentControl(botId, "call_2", { type: "steer", text: "focus" });
    if (!steer.ok) {
      const rows = await runInDurableObject(hub as never, (_h, state) =>
        state.storage.sql.exec("SELECT call_id, machine_id, status, connection_id FROM machine_calls").toArray(),
      );
      throw new Error("steer " + JSON.stringify(steer) + " rows " + JSON.stringify(rows));
    }
    const control = await frame(node, "call_control");
    expect(control.m).toBe(machineId);
    expect(control.id).toBe("call_2");
    expect(control.action).toMatchObject({ type: "steer", text: "focus" });

    const cancel = await stub.agentControl(botId, "call_2", { type: "cancel" });
    if (!cancel.ok) throw new Error("cancel " + JSON.stringify(cancel));
    await until(() => node.frames.some((f) => f.t === "call_control" && f.action.type === "cancel"));

    // Unknown call ids never produce a control frame.
    const missing = await stub.agentControl(botId, "call_missing", { type: "cancel" });
    expect(missing.ok).toBe(false);
  });
});
