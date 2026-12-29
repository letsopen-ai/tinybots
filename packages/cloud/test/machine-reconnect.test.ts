import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseFrameJson,
  serializeFrame,
  type Frame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import type { HubDO } from "../src/hub-do";
import { base64UrlEncode } from "../src/machines/crypto";
import { addActiveMachine, hubStub, type HubStub } from "./helpers";

const MIN = 60_000;
const KEEPS = { "x-tinybots-node-caps": "keep-calls" };

const tool = (name: string, kind: ToolDescriptor["kind"]): ToolDescriptor => ({
  def: { name, inputSchema: { type: "object" } },
  kind,
  readonly: false,
});
const TOOLS = [tool("run_command", "run"), tool("write_file", "fs"), tool("click", "screen")];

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

/** One paired computer and one bot on a Hub of its own. */
async function setup(name: string) {
  const hub = hubStub(`reconnect-${name}`);
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer;
  await addActiveMachine(hub, {
    id: "m_1",
    name: "laptop",
    pubkey: base64UrlEncode(new Uint8Array(raw)),
    createdAt: Date.now(),
  });
  await hub.createBot({ id: "bot_1", name: "Pip" });

  const connect = async (headers: Record<string, string> = KEEPS): Promise<Node> => {
    const response = await hub.fetch(
      new Request("https://hub.test/ws/node", { headers: { upgrade: "websocket", ...headers } }),
    );
    const ws = response.webSocket!;
    ws.accept();
    sockets.push(ws);
    const node: Node = { ws, frames: [], send: (frame) => ws.send(serializeFrame(frame)) };
    ws.addEventListener("message", (event) => {
      node.frames.push(parseFrameJson(String(event.data)));
    });
    node.send({
      t: "hello",
      m: "m_1",
      hub_id: "hub_main",
      platform: "macos",
      node_version: "0.1.0",
    });
    const { nonce } = await frame(node, "challenge");
    const signature = await crypto.subtle.sign(
      "Ed25519",
      keys.privateKey,
      new TextEncoder().encode(`${nonce}m_1hub_main`),
    );
    node.send({ t: "auth", sig: base64UrlEncode(new Uint8Array(signature)) });
    node.send({ t: "status", m: "m_1", paused: false, tools_hash: "sha256:x", tools: TOOLS });
    await frame(node, "hub_features");
    await until(async () => (await hub.getMachine("m_1"))?.toolsHash != null);
    return node;
  };
  const dispatch = (callId: string, name = "run_command") =>
    hub.dispatchMachineCall({
      machineId: "m_1",
      botId: "bot_1",
      origin: "chat",
      callId,
      tool: name,
      arguments: {},
      deadlineMs: 45 * MIN,
    });
  return { hub, connect, dispatch };
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not met in time");
}

async function frame<T extends Frame["t"]>(
  node: Node,
  type: T,
): Promise<Extract<Frame, { t: T }>> {
  await until(() => node.frames.some((entry) => entry.t === type));
  return node.frames.find((entry) => entry.t === type) as Extract<Frame, { t: T }>;
}

const row = (hub: HubStub, callId: string) =>
  runInDurableObject(hub, (_hub: HubDO, state) =>
    state.storage.sql
      .exec<{ status: string; connection_id: string }>(
        "SELECT status, connection_id FROM machine_calls WHERE call_id = ?",
        callId,
      )
      .one(),
  );
const alarmAt = (hub: HubStub) =>
  runInDurableObject(hub, (_hub: HubDO, state) => state.storage.getAlarm());
const isWaiting = async (hub: HubStub, callId: string) =>
  (await row(hub, callId)).connection_id.startsWith("waiting:");

async function drop(hub: HubStub, node: Node, callId: string): Promise<void> {
  node.ws.close(1000, "gone");
  await until(async () => (await isWaiting(hub, callId)) || (await row(hub, callId)).status !== "dispatching");
}

const done = (id: string, text: string): Frame => ({
  t: "result",
  m: "m_1",
  id,
  status: "ok",
  ms: 5,
  mcp: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } },
});

describe("calls that outlive a short disconnect", () => {
  it("moves a running command to the new connection and takes its result once", async () => {
    const { hub, connect, dispatch } = await setup("resume");
    const first = await connect();
    expect((await frame(first, "hub_features")).open_calls).toEqual([]);
    await dispatch("run:1");
    await drop(hub, first, "run:1");
    expect(await isWaiting(hub, "run:1")).toBe(true);
    expect(await hub.getMachineCallResult("run:1")).toBeNull();

    // The alarm wakes the Hub when it gives up, not at the call's own deadline.
    const alarm = (await alarmAt(hub))!;
    expect(alarm - Date.now()).toBeGreaterThan(4 * MIN);
    expect(alarm - Date.now()).toBeLessThanOrEqual(5 * MIN);

    const second = await connect();
    expect((await frame(second, "hub_features")).open_calls).toEqual(["run:1"]);
    expect((await row(hub, "run:1")).status).toBe("dispatching");
    // Asking again never sends the command a second time.
    expect(await dispatch("run:1")).toMatchObject({ ok: true });
    second.send(done("run:1", "built"));
    await until(async () => (await hub.getMachineCallResult("run:1")) !== null);
    expect(await hub.getMachineCallResult("run:1")).toMatchObject({ ok: true, status: "ok" });
    expect(second.frames.filter((entry) => entry.t === "call")).toEqual([]);
  });

  it("answers a plain call through the new connection", async () => {
    const { hub, connect } = await setup("plain");
    const first = await connect();
    const answer = hub.callMachine({
      machineId: "m_1",
      botId: "bot_1",
      origin: "chat",
      callId: "run:file",
      tool: "write_file",
      arguments: {},
      deadlineMs: MIN,
    });
    await frame(first, "call");
    await drop(hub, first, "run:file");
    const second = await connect();
    second.send(done("run:file", "saved"));
    expect(await answer).toMatchObject({ ok: true, status: "ok" });
  });

  it("fails screen calls, and every call of an older app, at once", async () => {
    const { hub, connect, dispatch } = await setup("at-once");
    // An older app gets no new field and keeps today's behavior.
    const older = await connect({});
    expect(await frame(older, "hub_features")).toEqual({ t: "hub_features", remote_update: true });
    await dispatch("run:old");
    await drop(hub, older, "run:old");
    expect(await hub.getMachineCallResult("run:old")).toMatchObject({ code: "unknown" });

    const node = await connect();
    await runInDurableObject(hub, (_hub: HubDO, state) => {
      // A screen call that is already running; starting one needs a screen lease.
      const connection = state.getWebSockets("node").map((ws) => ws.deserializeAttachment())
        .find((att) => att.stage === "authenticated").connectionId;
      state.storage.sql.exec(
        `INSERT INTO machine_calls (call_id, machine_id, connection_id, bot_id, origin, tool_name,
           status, async, deadline_at, created_at, updated_at)
         VALUES ('run:click', 'm_1', ?, 'bot_1', 'chat', 'click', 'dispatching', 1, ?, ?, ?)`,
        connection,
        Date.now() + MIN,
        Date.now(),
        Date.now(),
      );
    });
    await drop(hub, node, "run:click");
    expect(await hub.getMachineCallResult("run:click")).toMatchObject({ code: "unknown" });
  });

  it("fails a waiting call when an older app reconnects", async () => {
    const { hub, connect, dispatch } = await setup("downgrade");
    const first = await connect();
    await dispatch("run:1");
    await drop(hub, first, "run:1");
    await connect({});
    expect(await hub.getMachineCallResult("run:1")).toMatchObject({ code: "unknown" });
  });

  it("gives up after five minutes, then needs no early alarm", async () => {
    const { hub, connect, dispatch } = await setup("give-up");
    const first = await connect();
    await dispatch("run:1");
    await drop(hub, first, "run:1");
    await runInDurableObject(hub, async (instance: HubDO, state) => {
      state.storage.sql.exec(
        "UPDATE machine_calls SET connection_id = ? WHERE call_id = 'run:1'",
        `waiting:${Date.now() - 1}`,
      );
      await instance.alarm();
    });
    expect(await hub.getMachineCallResult("run:1")).toMatchObject({ code: "unknown" });
    await hub.ackMachineCallResult("run:1");
    // Only the ordinary clean-up of finished rows is left.
    const alarm = await alarmAt(hub);
    expect(alarm === null || alarm - Date.now() > 5 * MIN).toBe(true);
  });

  it("fails calls the computer lost, without touching the others", async () => {
    const { hub, connect, dispatch } = await setup("lost");
    const first = await connect();
    await dispatch("run:1");
    await dispatch("run:2");
    await drop(hub, first, "run:1");
    const second = await connect();
    second.send({ t: "lost_calls", m: "m_1", ids: ["run:1", "run:never"] });
    await until(async () => (await hub.getMachineCallResult("run:1")) !== null);
    expect(await hub.getMachineCallResult("run:1")).toMatchObject({ code: "unknown" });
    expect((await row(hub, "run:2")).status).toBe("dispatching");
  });

  it("does not offer a call that was stopped or whose computer was removed", async () => {
    const { hub, connect, dispatch } = await setup("stop");
    const first = await connect();
    await dispatch("run:1");
    await dispatch("run:2");
    await drop(hub, first, "run:1");
    expect(await hub.cancelMachineCall("m_1", "run:1")).toEqual({ ok: true });
    expect((await row(hub, "run:1")).status).toBe("unknown");
    const second = await connect();
    expect((await frame(second, "hub_features")).open_calls).toEqual(["run:2"]);

    await drop(hub, second, "run:2");
    await hub.revokeMachine("m_1");
    expect((await row(hub, "run:2")).status).toBe("unknown");
  });

  it("keeps a job waiting when the Hub itself restarts", async () => {
    const { hub, connect, dispatch } = await setup("restart");
    const node = await connect();
    await dispatch("run:1");
    await drop(hub, node, "run:1");
    // A new version of the Hub starts with the row but never saw the socket close.
    await runInDurableObject(hub, (instance: HubDO, state) => {
      state.storage.sql.exec(
        "UPDATE machine_calls SET connection_id = 'keep:lost' WHERE call_id = 'run:1'",
      );
      // A running timer would keep the old object from being evicted.
      const { pendingCalls } = instance as unknown as {
        pendingCalls: Map<string, { timer?: ReturnType<typeof setTimeout> }>;
      };
      for (const pending of pendingCalls.values()) clearTimeout(pending.timer);
    });
    await evictDurableObject(hub);
    expect(await hub.getMachineCallResult("run:1")).toBeNull();
    expect(await isWaiting(hub, "run:1")).toBe(true);
    expect((await alarmAt(hub))! - Date.now()).toBeLessThanOrEqual(5 * MIN);
  });
});
