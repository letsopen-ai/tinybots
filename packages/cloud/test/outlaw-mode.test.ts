import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiApproval, ApiBot, StepApprovalArguments } from "@tinybots/protocol";
import { askOwnerFirstTool } from "../src/ask-first/tool";
import { toApiApproval } from "../src/connectors/approval";
import { HubStore } from "../src/hub/store";
import { initializeSchema } from "../src/hub/schema";
import { buildStaticConversationPrompt } from "../src/bot/system-prompt";
import { computeBoundaryFingerprint } from "../src/bot/prefix";
import { ownerSession, rawHub, resetOwners, type OwnerSession } from "./approval-helpers";

const HOST = "outlaw-test.example.test";
let owner: OwnerSession;
let botId: string;
let otherBotId: string;

function sendJson(
  session: OwnerSession,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return session.send(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function passkeyProofFor(
  session: OwnerSession,
  change: Record<string, unknown>,
): Promise<{ type: "passkey"; response: unknown }> {
  const begun = await sendJson(session, "POST", "/api/auth/access-changes/options", { change });
  expect(begun.status).toBe(200);
  const body = (await begun.json()) as { mode: string; options: { challenge: string } };
  expect(body.mode).toBe("passkey");
  return { type: "passkey", response: await session.answer(body.options.challenge) };
}

beforeEach(async () => {
  await resetOwners();
  owner = await ownerSession(HOST, "outlaw-owner");
  const res1 = await sendJson(owner, "POST", "/api/bots", { name: "Rex" });
  expect(res1.status).toBe(201);
  botId = ((await res1.json()) as { bot: ApiBot }).bot.id;

  const res2 = await sendJson(owner, "POST", "/api/bots", { name: "Pip" });
  expect(res2.status).toBe(201);
  otherBotId = ((await res2.json()) as { bot: ApiBot }).bot.id;
});

describe("Outlaw mode API and passkey gating", () => {
  it("defaults outlawMode to false and refuses generic PATCH changes", async () => {
    const getRes = await owner.send(`/api/bots/${botId}`);
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);

    const listRes = await owner.send("/api/bots");
    expect(listRes.status).toBe(200);
    const list = ((await listRes.json()) as { bots: ApiBot[] }).bots;
    expect(list.every((b) => b.outlawMode === false)).toBe(true);

    const patchOn = await sendJson(owner, "PATCH", `/api/bots/${botId}`, { outlawMode: true });
    expect(patchOn.status).toBe(400);
    const afterPatch = await owner.send(`/api/bots/${botId}`);
    expect(((await afterPatch.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);

    const patchOff = await sendJson(owner, "PATCH", `/api/bots/${botId}`, { outlawMode: false });
    expect(patchOff.status).toBe(400);
  });

  it("requires a passkey proof to turn on, and turns off immediately without one", async () => {
    // Missing proof -> refused
    const refused = await sendJson(owner, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: true,
    });
    expect(refused.status).toBe(403);
    const stillOff = await owner.send(`/api/bots/${botId}`);
    expect(((await stillOff.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);

    // Proof bound to the other bot must be rejected
    const wrongBotProof = await passkeyProofFor(owner, {
      kind: "outlaw-mode",
      botId: otherBotId,
    });
    const wrongRes = await sendJson(owner, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: true,
      proof: wrongBotProof,
    });
    expect(wrongRes.status).toBe(403);

    // Valid proof enables only the targeted bot
    const proof = await passkeyProofFor(owner, { kind: "outlaw-mode", botId });
    const enabledRes = await sendJson(owner, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: true,
      proof,
    });
    expect(enabledRes.status).toBe(200);
    expect(((await enabledRes.json()) as { bot: ApiBot }).bot.outlawMode).toBe(true);

    // Other bot remains unaffected
    const otherRes = await owner.send(`/api/bots/${otherBotId}`);
    expect(((await otherRes.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);

    // Disabling requires no passkey and takes effect immediately
    const disabledRes = await sendJson(owner, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: false,
    });
    expect(disabledRes.status).toBe(200);
    expect(((await disabledRes.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);
  });

  it("rejects enabling from a device with an unfinished passkey step when Require passkey is off", async () => {
    const begun = await sendJson(owner, "POST", "/api/auth/require-passkey/options", {});
    expect(begun.status).toBe(200);
    const { options } = (await begun.json()) as { options: { challenge: string } };
    const off = await sendJson(owner, "POST", "/api/auth/require-passkey", {
      enabled: false,
      response: await owner.answer(options.challenge),
    });
    expect(off.status).toBe(200);

    // A setup-link device that has not checked its passkey yet must not widen access.
    const unfinished = await ownerSession(HOST, "Unfinished setup", null, "setup");
    const refused = await sendJson(unfinished, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: true,
      proof: { type: "not_required" },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: { code: "passkey_step_required", message: "Check your passkey on this device first." },
    });
    const stillOff = await owner.send(`/api/bots/${botId}`);
    expect(((await stillOff.json()) as { bot: ApiBot }).bot.outlawMode).toBe(false);

    // A device that finished its passkey step still turns it on without a prompt.
    const allowed = await sendJson(owner, "POST", `/api/bots/${botId}/outlaw-mode`, {
      enabled: true,
    });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { bot: ApiBot }).bot.outlawMode).toBe(true);
  });
});

describe("Outlaw mode store grants and isolation", () => {
  it("auto-grants steps, connector asks, and computer gates only when outlaw_mode is on", async () => {
    await runInDurableObject(rawHub(), (_hub, state) => {
      initializeSchema(state.storage.sql);
      // This test is about the grant rules, so keep the account passkey setting
      // off and still use a real finished device for the enabling proof.
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO hub_settings (key, value_json, updated_at) VALUES ('require_passkey', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        now,
      );
      const store = new HubStore(state.storage.sql, { now: () => Date.now() });
      const device = store.createDevice({ label: "Outlaw test Mac", tokenHash: "hash_outlaw_test" });
      const proof = {
        type: "not_required" as const,
        deviceId: device.id,
        changeDigest: "digest_outlaw_test",
      };
      const rex = store.createBot({ name: "RexOutlaw" });
      const pip = store.createBot({ name: "PipNormal" });
      const rexSession = store.createSession({ botId: rex.id, title: "Main" });
      const pipSession = store.createSession({ botId: pip.id, title: "Main" });

      const stepArgs: StepApprovalArguments = {
        kind: "pay",
        question: "Pay $42 to Acme?",
        facts: [{ label: "Amount", value: "$42" }],
        machineId: "mach_1",
        machineName: "MacBook",
        target: "Pay now",
      };

      // Pre-existing pending approval created BEFORE Outlaw mode is turned on
      const pendingBefore = store.createApproval({
        runId: "run_preexisting",
        botId: rex.id,
        machineId: "conn_1",
        toolName: "send_email",
        argsSummary: "Send invoice",
        kind: "connector",
        connectorId: "conn_1",
        connectorName: "Mail",
        sessionId: rexSession.id,
        callId: "call_pre",
        argumentsJson: "{}",
      });
      expect(pendingBefore.status).toBe("pending");

      // Off by default: all three return null
      expect(
        store.grantStepFromOutlawMode({
          runId: "run_off",
          botId: rex.id,
          sessionId: rexSession.id,
          callId: "call_1",
          machineId: "mach_1",
          machineName: "MacBook",
          argsSummary: "Pay: $42",
          step: stepArgs,
        }),
      ).toBeNull();
      expect(
        store.createConnectorOutlawApproval({
          runId: "run_off",
          botId: rex.id,
          connectorId: "conn_1",
          connectorName: "Mail",
          toolName: "send_email",
          argsSummary: "Send email",
          sessionId: rexSession.id,
          callId: "call_2",
          argumentsJson: "{}",
        }),
      ).toBeNull();
      expect(
        store.recordOutlawComputerGateStep({
          runId: "run_off",
          botId: rex.id,
          sessionId: rexSession.id,
          callId: "call_3",
          machineId: "mach_1",
          machineName: "MacBook",
          stepKind: "delete",
          target: "rm -rf build",
          question: "Run recursive delete",
        }),
      ).toBeNull();

      // Enable Outlaw mode only for Rex
      store.setBotOutlawMode(rex.id, true, proof, "digest_outlaw_test");

      // Step grant is pre-approved, marked outlaw_mode, single-use
      const stepGrant = store.grantStepFromOutlawMode({
        runId: "run_on",
        botId: rex.id,
        sessionId: rexSession.id,
        callId: "call_step",
        machineId: "mach_1",
        machineName: "MacBook",
        argsSummary: "Pay: Pay $42 to Acme?",
        step: stepArgs,
      });
      expect(stepGrant).not.toBeNull();
      expect(stepGrant!.status).toBe("approved");
      expect(stepGrant!.proofType).toBe("outlaw_mode");
      expect(stepGrant!.stepGrantExpiresAt).not.toBeNull();
      const apiStep = toApiApproval(stepGrant!);
      expect(apiStep.autoApprovedByOutlawMode).toBe(true);
      expect(apiStep.step?.autoApprovedByOutlawMode).toBe(true);

      // Consume once succeeds, second consume returns null
      expect(
        store.consumeStepGrant({
          botId: rex.id,
          sessionId: rexSession.id,
          runId: "run_on",
          machineId: "mach_1",
          kinds: ["pay"],
          callId: "call_click",
          label: "Pay now",
        }),
      ).not.toBeNull();
      expect(
        store.consumeStepGrant({
          botId: rex.id,
          sessionId: rexSession.id,
          runId: "run_on",
          machineId: "mach_1",
          kinds: ["pay"],
          callId: "call_click_2",
          label: "Pay now",
        }),
      ).toBeNull();

      // Connector auto-approval is immediately approved and marked outlaw_mode
      const connApproval = store.createConnectorOutlawApproval({
        runId: "run_on",
        botId: rex.id,
        connectorId: "conn_1",
        connectorName: "Mail",
        toolName: "send_email",
        argsSummary: "Send invoice",
        sessionId: rexSession.id,
        callId: "call_conn",
        argumentsJson: JSON.stringify({ to: "a@b.test" }),
      });
      expect(connApproval).not.toBeNull();
      expect(connApproval!.status).toBe("approved");
      expect(connApproval!.proofType).toBe("outlaw_mode");
      expect(toApiApproval(connApproval!).autoApprovedByOutlawMode).toBe(true);

      // Computer safety-net gate records immediately as used
      const gateAudit = store.recordOutlawComputerGateStep({
        runId: "run_on",
        botId: rex.id,
        sessionId: rexSession.id,
        callId: "call_gate",
        machineId: "mach_1",
        machineName: "MacBook",
        stepKind: "delete",
        target: "rm -rf tmp",
        question: "Run recursive delete rm -rf tmp",
      });
      expect(gateAudit).not.toBeNull();
      expect(gateAudit!.status).toBe("approved");
      expect(gateAudit!.proofType).toBe("outlaw_mode");
      expect(gateAudit!.stepGrantResult).toBe("used");

      // Pip is completely unaffected
      expect(
        store.grantStepFromOutlawMode({
          runId: "run_pip",
          botId: pip.id,
          sessionId: pipSession.id,
          callId: "call_pip",
          machineId: "mach_1",
          machineName: "MacBook",
          argsSummary: "Pay: $42",
          step: stepArgs,
        }),
      ).toBeNull();

      // Pre-existing pending approval stayed pending
      expect(store.getApproval(pendingBefore.id)?.status).toBe("pending");

      // Turning off takes effect immediately
      store.setBotOutlawMode(rex.id, false);
      expect(
        store.grantStepFromOutlawMode({
          runId: "run_after_off",
          botId: rex.id,
          sessionId: rexSession.id,
          callId: "call_after",
          machineId: "mach_1",
          machineName: "MacBook",
          argsSummary: "Pay: $42",
          step: stepArgs,
        }),
      ).toBeNull();
      // Pre-existing pending approval is still pending
      expect(store.getApproval(pendingBefore.id)?.status).toBe("pending");
    });
  });

  it("revokes unused Outlaw grants when the mode is turned off and refuses stale ones when consumed", async () => {
    await runInDurableObject(rawHub(), (_hub, state) => {
      initializeSchema(state.storage.sql);
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO hub_settings (key, value_json, updated_at) VALUES ('require_passkey', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        now,
      );
      const store = new HubStore(state.storage.sql, { now: () => Date.now() });
      const device = store.createDevice({ label: "Outlaw revoke Mac", tokenHash: "hash_outlaw_revoke" });
      const proof = {
        type: "not_required" as const,
        deviceId: device.id,
        changeDigest: "digest_outlaw_revoke",
      };
      const bot = store.createBot({ name: "RexRevoke" });
      const session = store.createSession({ botId: bot.id, title: "Main" });
      const grantInput = {
        runId: "run_revoke",
        botId: bot.id,
        sessionId: session.id,
        machineId: "mach_1",
        machineName: "MacBook",
        argsSummary: "Pay: Pay $42 to Acme?",
        step: {
          kind: "pay" as const,
          question: "Pay $42 to Acme?",
          facts: [{ label: "Amount", value: "$42" }],
          machineId: "mach_1",
          machineName: "MacBook",
          target: "Pay now",
        },
      };
      const consume = (callId: string) =>
        store.consumeStepGrant({
          botId: bot.id,
          sessionId: session.id,
          runId: "run_revoke",
          machineId: "mach_1",
          kinds: ["pay"],
          callId,
          label: "Pay now",
        });

      store.setBotOutlawMode(bot.id, true, proof, "digest_outlaw_revoke");
      const first = store.grantStepFromOutlawMode({ ...grantInput, callId: "call_1" });
      expect(first).not.toBeNull();

      // Turning Outlaw mode off cancels the unused grant before it can be spent.
      store.setBotOutlawMode(bot.id, false);
      const revoked = store.getApproval(first!.id)!;
      expect(revoked.stepGrantResult).toBe("cancelled");
      expect(consume("call_after_off")).toBeNull();

      // Even if a grant row was somehow not swept, spending it checks the live flag.
      store.setBotOutlawMode(bot.id, true, proof, "digest_outlaw_revoke");
      const second = store.grantStepFromOutlawMode({ ...grantInput, callId: "call_2" });
      expect(second).not.toBeNull();
      state.storage.sql.exec("UPDATE bots SET outlaw_mode = 0 WHERE id = ?", bot.id);
      expect(consume("call_stale")).toBeNull();
      expect(store.getApproval(second!.id)?.stepGrantUsedAt).toBeNull();
    });
  });

  it("revokes unused Outlaw connector approvals when the mode is turned off and refuses stale ones when claimed", async () => {
    await runInDurableObject(rawHub(), (_hub, state) => {
      initializeSchema(state.storage.sql);
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO hub_settings (key, value_json, updated_at) VALUES ('require_passkey', 'false', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        now,
      );
      const store = new HubStore(state.storage.sql, { now: () => Date.now() });
      const device = store.createDevice({
        label: "Outlaw connector Mac",
        tokenHash: "hash_outlaw_connector",
      });
      const proof = {
        type: "not_required" as const,
        deviceId: device.id,
        changeDigest: "digest_outlaw_connector",
      };
      const bot = store.createBot({ name: "RexConnector" });
      const other = store.createBot({ name: "PipConnector" });
      const session = store.createSession({ botId: bot.id, title: "Main" });
      const connectorInput = {
        runId: "run_connector",
        botId: bot.id,
        connectorId: "conn_1",
        connectorName: "Mail",
        toolName: "send_email",
        argsSummary: "Send invoice",
        sessionId: session.id,
        argumentsJson: JSON.stringify({ to: "owner@example.test" }),
      };
      const usedAt = (id: string) =>
        state.storage.sql
          .exec<{ used_at: number | null }>("SELECT used_at FROM approvals WHERE id = ?", id)
          .toArray()[0]?.used_at ?? null;

      store.setBotOutlawMode(bot.id, true, proof, "digest_outlaw_connector");

      // An Outlaw-auto-approved connector call may be waiting for sign-in or a
      // token refresh before it is claimed.
      const first = store.createConnectorOutlawApproval({
        ...connectorInput,
        callId: "call_conn_1",
      });
      expect(first).not.toBeNull();
      expect(first!.status).toBe("approved");
      expect(first!.proofType).toBe("outlaw_mode");

      // Turning Outlaw mode off cancels it before it can be claimed.
      store.setBotOutlawMode(bot.id, false);
      const revoked = store.getApproval(first!.id)!;
      expect(revoked.status).toBe("cancelled");
      expect(revoked.resolvedAt).not.toBeNull();
      expect(store.claimApprovalUse(first!.id)).toBe(false);
      expect(usedAt(first!.id)).toBeNull();

      // Even if a row was somehow not swept, claiming checks the live flag.
      store.setBotOutlawMode(bot.id, true, proof, "digest_outlaw_connector");
      const second = store.createConnectorOutlawApproval({
        ...connectorInput,
        callId: "call_conn_2",
      });
      expect(second).not.toBeNull();
      state.storage.sql.exec("UPDATE bots SET outlaw_mode = 0 WHERE id = ?", bot.id);
      expect(store.claimApprovalUse(second!.id)).toBe(false);
      expect(usedAt(second!.id)).toBeNull();

      // While Outlaw mode is on, the same approval is claimable.
      store.setBotOutlawMode(bot.id, true, proof, "digest_outlaw_connector");
      const third = store.createConnectorOutlawApproval({
        ...connectorInput,
        callId: "call_conn_3",
      });
      expect(third).not.toBeNull();
      expect(store.claimApprovalUse(third!.id)).toBe(true);
      expect(usedAt(third!.id)).not.toBeNull();

      // Sweeping one bot's mode off leaves other bots' Outlaw approvals alone.
      const otherSession = store.createSession({ botId: other.id, title: "Main" });
      const otherDigest = "digest_outlaw_connector_other";
      store.setBotOutlawMode(
        other.id,
        true,
        { ...proof, changeDigest: otherDigest },
        otherDigest,
      );
      const otherApproval = store.createConnectorOutlawApproval({
        ...connectorInput,
        botId: other.id,
        runId: "run_other",
        sessionId: otherSession.id,
        callId: "call_other",
      });
      expect(otherApproval).not.toBeNull();
      store.setBotOutlawMode(bot.id, false);
      expect(store.getApproval(otherApproval!.id)?.status).toBe("approved");
      expect(store.claimApprovalUse(otherApproval!.id)).toBe(true);
    });
  });

  it("askOwnerFirstTool resolves immediately without parking when Outlaw grant succeeds", async () => {
    const events: Array<{ kind: string; approval: ApiApproval }> = [];
    let parked = false;
    let createCalled = false;

    const now = Date.now();
    const fakeRun = {
      id: "run_1",
      sessionId: "sess_1",
      origin: "chat" as const,
      paused: false,
    };

    const tool = askOwnerFirstTool({
      now: () => new Date(now),
      currentRun: () => fakeRun,
      verifyRunToken: () => true,
      isPaused: () => false,
      checkCeiling: async () => null,
      parkTool: () => {
        parked = true;
      },
      clearParkedTool: () => {},
      recordToolCall: () => {},
      stepApprovals: {
        resolveStepMachine: async () => ({ ok: true, id: "mach_1", name: "MacBook" }),
        createStepApproval: async () => {
          createCalled = true;
          throw new Error("should not create pending approval");
        },
        grantFromOwnerWords: async () => null,
        grantFromOutlawMode: async (input: {
          run: { id: string; sessionId: string };
          callId: string;
          argsSummary: string;
          step: StepApprovalArguments;
        }) => ({
          id: "apr_outlaw",
          runId: input.run.id,
          botId: "bot_1",
          machineId: input.step.machineId,
          toolName: "ask_owner_first",
          argsSummary: input.argsSummary,
          status: "approved",
          decisionBy: "outlaw_mode",
          createdAt: now,
          resolvedAt: now,
          kind: "step",
          connectorId: null,
          connectorName: input.step.machineName,
          connectorHost: null,
          sessionId: input.run.sessionId,
          callId: input.callId,
          argumentsJson: JSON.stringify(input.step),
          decision: "allow_once",
          expiresAt: now + 60_000,
          decisionDeviceId: null,
          decisionDeviceLabel: null,
          proofType: "outlaw_mode",
          proofCredentialId: null,
          closedReason: null,
          stepKind: input.step.kind,
          stepGrantExpiresAt: now + 30 * 60_000,
          stepGrantUsedAt: null,
          stepGrantCallId: null,
          stepGrantResult: null,
          stepGrantSawUnknown: false,
        }),
        stepApp: async () => null,
        getApproval: async () => null,
        expireApproval: async () => null,
        cancelApproval: async () => null,
        activateStepGrant: async () => null,
        rememberStepApproval: () => {},
        forgetStepApproval: () => {},
        appendApprovalEvent: (kind: "requested" | "resolved", approval: ApiApproval) => {
          events.push({ kind, approval });
        },
        approvalTtlMs: () => 60_000,
      },
    } as never);

    const result = await tool.execute(
      {
        kind: "send",
        question: "Send email to Bob?",
        facts: [{ label: "To", value: "bob@example.com" }],
        target: "Send button",
      },
      { conversationId: "sess_1", callId: "call_1", taskId: 1, checkpoint: undefined } as never,
      undefined as never,
    );

    expect(parked).toBe(false);
    expect(createCalled).toBe(false);
    expect("kind" in result).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("resolved");
    expect(events[0]!.approval.autoApprovedByOutlawMode).toBe(true);
    expect(JSON.stringify(result)).toContain("Auto-approved by Outlaw mode");
  });

  it("updates prompt and boundary fingerprint only when outlawMode is on", () => {
    const promptOff = buildStaticConversationPrompt({ machines: [], outlawMode: false });
    const promptOn = buildStaticConversationPrompt({ machines: [], outlawMode: true });
    expect(promptOff).not.toContain("Outlaw mode is ON");
    expect(promptOn).toContain("Outlaw mode is ON");
    expect(promptOn).toContain("request_secret");

    const baseBot = {
      name: "Rex",
      personality: "Helpful",
      soul: "",
      autoMemory: true,
      pinnedMachineId: null,
    };
    const fpOff = computeBoundaryFingerprint({ bot: { ...baseBot, outlawMode: false }, machines: [], connectors: [] });
    const fpDefault = computeBoundaryFingerprint({ bot: baseBot, machines: [], connectors: [] });
    const fpOn = computeBoundaryFingerprint({ bot: { ...baseBot, outlawMode: true }, machines: [], connectors: [] });
    expect(fpOff).toBe(fpDefault);
    expect(fpOn).not.toBe(fpOff);
  });
});
