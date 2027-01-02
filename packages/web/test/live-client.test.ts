import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiAppEvent, ApiEvent } from "@tinybots/protocol";
import { LiveApiError, LiveClient } from "../src/lib/live";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  message(event: unknown): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }

  rawMessage(data: string): void {
    this.onmessage?.({ data });
  }

  serverClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

const appState: ApiAppEvent = {
  type: "app.state",
  at: 1,
  bots: [],
  machines: [],
};

describe("LiveClient app event stream", () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    FakeSocket.instances = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens one app stream, syncs cursors, and reconnects from the latest cursor", () => {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const cursors: Record<string, number> = { "bot 1": 3 };
    const events: ApiEvent[] = [];
    const appEvents: ApiAppEvent[] = [];
    const statuses: string[] = [];
    const close = client.connectStream(
      () => cursors,
      {
        onEvent(botId, event) {
          if (event.seq <= (cursors[botId] ?? 0)) return;
          cursors[botId] = event.seq;
          events.push(event);
        },
        onAppEvent(event) {
          appEvents.push(event);
        },
        onStatus(status) {
          statuses.push(status);
        },
      },
    );
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0]?.url).toBe("wss://hub.example.test/api/events");
    const first = FakeSocket.instances[0]!;
    first.open();
    expect(statuses).toEqual(["connecting"]);
    expect(JSON.parse(first.sent[0]!)).toEqual({
      type: "sync",
      v: 2,
      cursors: { "bot 1": 3 },
    });

    first.message(appState);
    const event = {
      seq: 4,
      botId: "bot 1",
      at: 1,
      type: "run.delta",
      sessionId: "s1",
      runId: "r1",
      text: "Hi",
    } as ApiEvent;
    first.message(event);
    // Status stays connecting until the server marks catch-up complete.
    expect(statuses).toEqual(["connecting"]);
    first.message({ type: "ready", at: 2 });
    expect(statuses).toEqual(["connecting", "open"]);
    expect(appEvents).toHaveLength(1);
    expect(events).toHaveLength(1);

    // Duplicate frames are filtered by the cursor, even when replayed.
    first.message(event);
    expect(events).toHaveLength(1);

    first.serverClose();
    expect(statuses.at(-1)).toBe("closed");

    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.instances[1]!;
    expect(second.url).toBe("wss://hub.example.test/api/events");
    second.open();
    expect(JSON.parse(second.sent[0]!)).toEqual({
      type: "sync",
      v: 2,
      cursors: { "bot 1": 4 },
    });
    second.message({ type: "ready", at: 3 });
    second.message(event);
    expect(events).toHaveLength(1);
    close();
  });

  it("uses a static heartbeat and reconnects when no pong arrives", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const statuses: string[] = [];
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    expect(statuses.at(-1)).toBe("open");

    vi.advanceTimersByTime(20_000);
    expect(first.sent).toContain('{"t":"ping"}');
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(statuses.at(-1)).toBe("connecting");

    // A pong keeps the connection alive.
    const second = FakeSocket.instances[1]!;
    second.open();
    second.message({ type: "ready", at: 2 });
    vi.advanceTimersByTime(20_000);
    expect(second.sent.at(-1)).toBe('{"t":"ping"}');
    second.rawMessage('{"t":"pong"}');
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.instances).toHaveLength(2);
    close();
  });

  it("reconnects when ready never arrives even while pongs keep arriving", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const statuses: string[] = [];
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    for (let second = 0; second < 10; second += 1) {
      vi.advanceTimersByTime(1_000);
      first.rawMessage('{"t":"pong"}');
    }
    expect(statuses.at(-1)).toBe("closed");
    expect(FakeSocket.instances).toHaveLength(1);

    // First failed attempt uses attempt 0: 500ms * 0.75 = 375ms.
    vi.advanceTimersByTime(374);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.instances[1]!;
    second.open();
    for (let tick = 0; tick < 10; tick += 1) {
      vi.advanceTimersByTime(1_000);
      second.rawMessage('{"t":"pong"}');
    }
    expect(statuses.at(-1)).toBe("closed");
    expect(FakeSocket.instances).toHaveLength(2);

    // The deadline did not reset the backoff counter: 1000ms * 0.75 = 750ms.
    vi.advanceTimersByTime(749);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    close();
  });

  it("reconnects with exponential backoff and jitter", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      { onEvent() {}, onAppEvent() {}, onStatus() {} },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    first.serverClose();

    // base 500ms with random 0.5 => 375ms.
    vi.advanceTimersByTime(374);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);

    const second = FakeSocket.instances[1]!;
    second.open();
    second.serverClose();
    // base 1000ms with random 0.5 => 750ms.
    vi.advanceTimersByTime(749);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    close();
  });

  function withVisibility(initial: DocumentVisibilityState) {
    let visibility = initial;
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    return {
      set(next: DocumentVisibilityState) {
        visibility = next;
      },
      restore() {
        if (original) Object.defineProperty(document, "visibilityState", original);
      },
    };
  }

  it("hidden long then visible: probes once and reuses a healthy socket on pong", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("hidden");
    const reasons: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus() {},
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    const pingsBefore = first.sent.filter((frame) => frame === '{"t":"ping"}').length;

    // Background timers freeze; the timestamp is old, but that is not death.
    vi.setSystemTime(Date.now() + 45_000);
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(FakeSocket.instances).toHaveLength(1);
    expect(first.sent.filter((frame) => frame === '{"t":"ping"}').length).toBe(pingsBefore + 1);

    first.rawMessage('{"t":"pong"}');
    vi.advanceTimersByTime(5_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(reasons).toEqual(["boot"]);
    close();
    visibility.restore();
  });

  it("probe timeout (2.5 s foreground) rebuilds a zombie OPEN socket once", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("hidden");
    const reasons: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus() {},
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    vi.setSystemTime(Date.now() + 60_000);
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    // The socket is still OPEN and the probe is pending: no second socket yet.
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(2_499);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "timeout"]);
    close();
    visibility.restore();
  });

  it("coalesces visibility, non-bfcache pageshow and online into one probe", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("visible");
    const reasons: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus() {},
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    const pingsBefore = first.sent.filter((frame) => frame === '{"t":"ping"}').length;
    vi.setSystemTime(Date.now() + 30_000);
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.instances).toHaveLength(1);
    expect(first.sent.filter((frame) => frame === '{"t":"ping"}').length).toBe(pingsBefore + 1);
    // Any inbound frame (not only a pong) proves the link is alive.
    first.message({ seq: 1, botId: "b", at: 1, type: "run.delta", sessionId: "s", runId: "r", text: "x" } as ApiEvent);
    vi.advanceTimersByTime(3_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(reasons).toEqual(["boot"]);
    close();
    visibility.restore();
  });

  it("bfcache pageshow forces a rebuild, coalesces in-flight bursts, and online during backoff rebuilds immediately", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const reasons: string[] = [];
    const statuses: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    const bfcache = new Event("pageshow");
    Object.defineProperty(bfcache, "persisted", { value: true });
    window.dispatchEvent(bfcache);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "pageshow"]);

    // While the bfcache recovery socket is still CONNECTING, an immediate
    // online/pageshow burst coalesces onto it instead of spawning more sockets.
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(bfcache);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "pageshow"]);

    // Once that socket closes and enters backoff, online rebuilds immediately
    // without waiting for the backoff timer.
    FakeSocket.instances[1]!.serverClose();
    expect(statuses.at(-1)).toBe("closed");
    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.instances).toHaveLength(3);
    expect(reasons).toEqual(["boot", "pageshow", "online"]);
    close();
  });

  it("F361-1: coalesces visibilitychange + pageshow + online burst while socket is CLOSED (readyState 3)", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("visible");
    const reasons: string[] = [];
    const statuses: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    // Simulate a closed socket (readyState 3, waiting on reconnect backoff).
    first.serverClose();
    expect(first.readyState).toBe(3);
    expect(FakeSocket.instances).toHaveLength(1);

    // Fire all three recovery events in the same tick.
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));

    // Exactly one new WebSocket is constructed for the entire burst.
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "visibility"]);

    // Opening the single recovery socket sends sync + at most one short probe,
    // and receiving ready restores OPEN/ready without spawning another socket.
    const second = FakeSocket.instances[1]!;
    second.open();
    expect(second.sent.filter((frame) => frame === '{"t":"ping"}')).toHaveLength(1);
    second.message({ type: "ready", at: 2 });
    expect(statuses.at(-1)).toBe("open");
    vi.advanceTimersByTime(5_000);
    expect(FakeSocket.instances).toHaveLength(2);
    close();
    visibility.restore();
  });

  it("F361-1: coalesces visibilitychange + pageshow + online burst while socket is CONNECTING (readyState 0) and while reconnect is in flight", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("visible");
    const reasons: string[] = [];
    const statuses: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    const bootSocket = FakeSocket.instances[0]!;
    expect(bootSocket.readyState).toBe(0);

    // Burst while initial socket is CONNECTING (0): first recovery event
    // forces one replacement; remaining events in the burst coalesce.
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "visibility"]);

    // Another burst while that recovery reconnect is still in flight (CONNECTING):
    // zero additional sockets are created.
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "visibility"]);

    // When the in-flight socket opens, one pending probe runs; if it gets no
    // response within 2.5s it times out, or if ready/pong arrives it settles cleanly.
    const second = FakeSocket.instances[1]!;
    second.open();
    expect(second.sent.filter((frame) => frame === '{"t":"ping"}')).toHaveLength(1);
    second.message({ type: "ready", at: 2 });
    expect(statuses.at(-1)).toBe("open");
    vi.advanceTimersByTime(5_000);
    expect(FakeSocket.instances).toHaveLength(2);
    close();
    visibility.restore();
  });

  it("N371-4: probe timeout reconnect coalesces online + pageshow burst while replacement socket is CONNECTING", () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const visibility = withVisibility("visible");
    const reasons: string[] = [];
    const statuses: string[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({}),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus(status) {
          statuses.push(status);
        },
        onReconnect(reason) {
          reasons.push(reason);
        },
      },
    );
    // Socket #1 is OPEN (zombie: ignores pings).
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "ready", at: 1 });
    expect(FakeSocket.instances).toHaveLength(1);

    // Foreground visibility triggers probe on OPEN zombie socket; probe times out -> socket #2 (CONNECTING).
    visibility.set("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(first.sent.filter((frame) => frame === '{"t":"ping"}')).toHaveLength(1);
    vi.advanceTimersByTime(2_600);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "timeout"]);
    expect(FakeSocket.instances[1]!.readyState).toBe(0);

    // Burst online + pageshow while socket #2 is still CONNECTING: must coalesce, NOT spawn socket #3.
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("pageshow"));
    const bfcache = new Event("pageshow");
    Object.defineProperty(bfcache, "persisted", { value: true });
    window.dispatchEvent(bfcache);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(reasons).toEqual(["boot", "timeout"]);

    // Socket #2 opens and receives ready -> recovers cleanly with only 2 sockets total.
    const second = FakeSocket.instances[1]!;
    second.open();
    second.message({ type: "ready", at: 2 });
    expect(statuses.at(-1)).toBe("open");
    vi.advanceTimersByTime(5_000);
    expect(FakeSocket.instances).toHaveLength(2);
    close();
    visibility.restore();
  });

  it("delivers v2 caught_up frames in order to the handler", () => {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const caught: unknown[] = [];
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });
    const close = client.connectStream(
      () => ({ bot_1: 12 }),
      {
        onEvent() {},
        onAppEvent() {},
        onStatus() {},
        onCaughtUp(frame) {
          caught.push(frame);
        },
      },
    );
    const first = FakeSocket.instances[0]!;
    first.open();
    first.message({ type: "caught_up", botId: "bot_1", latestSeq: 12, resetRequired: false });
    first.message({ type: "caught_up", botId: "bot_1", latestSeq: 5, resetRequired: true, reason: "cursor_ahead" });
    expect(caught).toEqual([
      { type: "caught_up", botId: "bot_1", latestSeq: 12, resetRequired: false },
      { type: "caught_up", botId: "bot_1", latestSeq: 5, resetRequired: true, reason: "cursor_ahead" },
    ]);
    close();
  });

  it("sends queue/interrupt modes and queue management requests to the expected endpoints", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, removed: true, cleared: 1, queuedMessages: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new LiveClient({ baseUrl: "https://hub.example.test" });

    await client.sendMessage("bot_1", "sess_1", {
      text: "Next task",
      clientId: "cid_1",
      mode: "queue",
    });
    await client.sendMessage("bot_1", "sess_1", {
      text: "Urgent task",
      clientId: "cid_2",
      mode: "interrupt",
    });
    await client.removeQueuedMessage("bot_1", "sess_1", "q_1");
    await client.clearQueuedMessages("bot_1", "sess_1");
    await client.dispatchQueuedMessage("bot_1", "sess_1", "q_2");
    await client.interruptQueuedMessages("bot_1", "sess_1");

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://hub.example.test/api/bots/bot_1/sessions/sess_1/messages",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      text: "Next task",
      clientId: "cid_1",
      mode: "queue",
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      text: "Urgent task",
      clientId: "cid_2",
      mode: "interrupt",
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "https://hub.example.test/api/bots/bot_1/sessions/sess_1/queue/q_1",
    );
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe("DELETE");
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      "https://hub.example.test/api/bots/bot_1/sessions/sess_1/queue",
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("DELETE");
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      "https://hub.example.test/api/bots/bot_1/sessions/sess_1/queue/q_2/interrupt",
    );
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[5]?.[0]).toBe(
      "https://hub.example.test/api/bots/bot_1/sessions/sess_1/queue/interrupt",
    );
    expect(fetchMock.mock.calls[5]?.[1]?.method).toBe("POST");
  });
  it("rejects an archived-session 409 error body from queue/interrupt as a LiveApiError", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: { code: "session_archived", message: "this chat is archived; restore it first" },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new LiveClient({ baseUrl: "https://hub.example.test" });
      let caught: unknown;
      try {
        await client.interruptQueuedMessages("bot_1", "sess_1");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LiveApiError);
      const error = caught as LiveApiError;
      expect(error.status).toBe(409);
      expect(error.code).toBe("session_archived");
      expect(error.message).toBe("this chat is archived; restore it first");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves a normal 409 refusal body from queue/interrupt without throwing", async () => {
    const refusal = {
      accepted: false,
      blocked: {
        reason: "daily_limit",
        message: "Daily limit reached.",
        recovery: "Try again",
        nothingRan: true,
      },
      draft: "",
    };
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(refusal), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new LiveClient({ baseUrl: "https://hub.example.test" });
      await expect(client.interruptQueuedMessages("bot_1", "sess_1")).resolves.toEqual(refusal);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("sends a reply click with its client id and reports an archived chat's refusal", async () => {
  const request = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json(
      { error: { code: "session_archived", message: "this chat is archived; restore it first" } },
      { status: 409 },
    ),
  );
  vi.stubGlobal("fetch", request);
  try {
    const client = new LiveClient();
    await expect(
      client.clickReply("bot_1", "sess_1", "msg_1", "pick", "b1", 0, "cid_1"),
    ).rejects.toThrow("this chat is archived; restore it first");
    expect(request.mock.calls[0]?.[0]).toBe("/api/bots/bot_1/sessions/sess_1/messages/msg_1/click");
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      elementId: "pick",
      blockId: "b1",
      option: 0,
      clientId: "cid_1",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses the archive, restore, permanent deletion and retention endpoints", async () => {
  const request = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
  vi.stubGlobal("fetch", request);
  try {
    const client = new LiveClient();
    await client.listArchivedSessions("a b");
    await client.archiveSession("a b", "c/d");
    await client.restoreSession("a b", "c/d");
    await client.deleteSession("a b", "c/d");
    await client.getArchiveRetention();
    await client.saveArchiveRetention(42);
    await client.saveArchiveRetention(null);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method ?? "GET", init?.body])).toEqual([
      ["/api/bots/a%20b/sessions?archived=1", "GET", undefined],
      ["/api/bots/a%20b/sessions/c%2Fd/archive", "POST", undefined],
      ["/api/bots/a%20b/sessions/c%2Fd/unarchive", "POST", undefined],
      ["/api/bots/a%20b/sessions/c%2Fd", "DELETE", undefined],
      ["/api/settings/archive-retention", "GET", undefined],
      ["/api/settings/archive-retention", "PUT", JSON.stringify({ retentionDays: 42 })],
      ["/api/settings/archive-retention", "PUT", JSON.stringify({ retentionDays: null })],
    ]);
    expect(request.mock.calls.every(([, init]) => init?.credentials === "include")).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
