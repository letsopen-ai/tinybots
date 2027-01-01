import { describe, expect, it } from "vitest";
import type { AgentActivityEvent } from "@tinybots/protocol";
import {
  agentActivityIsActive,
  agentActivityLabel,
  applyAgentActivityEvent,
  newAgentActivity,
  reduceAgentActivitySnapshot,
} from "../src/lib/agent-activity";

const ev = (seq: number, event: AgentActivityEvent["event"]): AgentActivityEvent => ({
  seq,
  ts: 1000 + seq,
  event,
});

describe("agent activity reducer", () => {
  it("applies started, text chunks, tools, plan and usage in order", () => {
    let state = newAgentActivity("call_1", "m_1");
    expect(agentActivityIsActive(state)).toBe(true);
    state = applyAgentActivityEvent(
      state,
      ev(1, {
        kind: "started",
        runtime: "acp",
        agent: "antigravity",
        can_steer: false,
        can_permission: true,
        agent_name: "Antigravity ACP Server",
        agent_version: "1.6.7",
      }),
    );
    expect(agentActivityLabel(state)).toBe("Antigravity");
    expect(state.status).toBe("running");
    state = applyAgentActivityEvent(state, ev(2, { kind: "message_delta", block_id: "m1", text: "Hel" }));
    state = applyAgentActivityEvent(state, ev(3, { kind: "message_delta", block_id: "m1", text: "lo" }));
    state = applyAgentActivityEvent(state, ev(4, { kind: "thought_delta", block_id: "t1", text: "hmm" }));
    state = applyAgentActivityEvent(
      state,
      ev(5, { kind: "tool_call", tool_call_id: "tc1", title: "Edit main", tool_kind: "edit", status: "pending" }),
    );
    state = applyAgentActivityEvent(
      state,
      ev(6, {
        kind: "tool_call",
        tool_call_id: "tc1",
        title: "Edit main",
        status: "completed",
        locations: ["src/main.rs"],
        content: "diff src/main.rs",
      }),
    );
    state = applyAgentActivityEvent(state, ev(7, { kind: "plan", entries: [{ content: "Do work", status: "completed" }] }));
    state = applyAgentActivityEvent(state, ev(8, { kind: "usage", used: 420, size: 100000 }));
    state = applyAgentActivityEvent(
      state,
      ev(9, { kind: "status", state: "completed", stop_reason: "end_turn" }),
    );

    expect(state.blocks).toEqual([
      { id: "m1", kind: "message", text: "Hello" },
      { id: "t1", kind: "thought", text: "hmm" },
    ]);
    expect(state.tools).toHaveLength(1);
    expect(state.tools[0]).toMatchObject({ id: "tc1", status: "completed", content: "diff src/main.rs" });
    expect(state.plan[0]).toMatchObject({ content: "Do work", status: "completed" });
    expect(state.usage).toMatchObject({ used: 420, size: 100000 });
    expect(state.status).toBe("completed");
    expect(state.stopReason).toBe("end_turn");
    expect(agentActivityIsActive(state)).toBe(false);
  });

  it("is idempotent by seq and ignores older events", () => {
    let state = applyAgentActivityEvent(newAgentActivity("c"), ev(1, { kind: "message_delta", block_id: "m", text: "a" }));
    const again = applyAgentActivityEvent(state, ev(1, { kind: "message_delta", block_id: "m", text: "a" }));
    expect(again).toBe(state);
    const older = applyAgentActivityEvent(state, ev(0, { kind: "message_delta", block_id: "m", text: "x" }));
    expect(older).toBe(state);
  });

  it("tracks permission request and resolution", () => {
    let state = newAgentActivity("c");
    state = applyAgentActivityEvent(
      state,
      ev(1, {
        kind: "permission_request",
        approval_id: "ap_1",
        title: "Write main.rs",
        risk: "agent requests permission",
        options: [
          { option_id: "allow", name: "Allow once", kind: "allow_once" },
          { option_id: "deny", name: "Deny", kind: "reject_once" },
        ],
        expires_at: 9999,
      }),
    );
    expect(state.status).toBe("waiting_permission");
    expect(state.permissions.ap_1?.approvalId).toBe("ap_1");
    state = applyAgentActivityEvent(
      state,
      ev(2, { kind: "permission_resolved", approval_id: "ap_1", outcome: "allowed", option_id: "allow" }),
    );
    expect(state.permissions).toEqual({});
    expect(state.permissionOutcome).toBe("allowed");
    expect(state.status).toBe("running");
  });

  it("keeps parallel permission requests until each one resolves", () => {
    let state = newAgentActivity("c");
    const request = (seq: number, id: string): AgentActivityEvent =>
      ev(seq, {
        kind: "permission_request",
        approval_id: id,
        title: `Tool ${id}`,
        risk: "agent requests permission",
        options: [{ option_id: "allow", name: "Allow once", kind: "allow_once" }],
        expires_at: 9999,
      });
    state = applyAgentActivityEvent(state, request(1, "a"));
    state = applyAgentActivityEvent(state, request(2, "b"));
    expect(Object.keys(state.permissions).sort()).toEqual(["a", "b"]);
    state = applyAgentActivityEvent(state, ev(3, { kind: "permission_resolved", approval_id: "a", outcome: "expired" }));
    expect(Object.keys(state.permissions)).toEqual(["b"]);
    expect(state.status).toBe("waiting_permission");
    state = applyAgentActivityEvent(state, ev(4, { kind: "permission_resolved", approval_id: "b", outcome: "allowed" }));
    expect(state.permissions).toEqual({});
    expect(state.status).toBe("running");
  });

  it("reduces snapshots and skips duplicate seqs", () => {
    const state = reduceAgentActivitySnapshot({
      callId: "c1",
      sessionId: "s1",
      machineId: "m1",
      events: [
        ev(2, { kind: "message_delta", block_id: "b", text: "world" }),
        ev(1, { kind: "message_delta", block_id: "b", text: "hello " }),
        ev(2, { kind: "message_delta", block_id: "b", text: "world" }),
      ],
    });
    expect(state.blocks[0]?.text).toBe("hello world");
    expect(state.seq).toBe(2);
  });
});
