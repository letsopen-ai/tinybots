import { useState } from "react";
import type { AgentControlActionRequest } from "@tinybots/protocol";
import {
  agentActivityIsActive,
  agentActivityLabel,
  type AgentActivityState,
} from "@/lib/agent-activity";

interface Props {
  botId: string;
  activity: AgentActivityState;
  onControl: (action: AgentControlActionRequest) => Promise<{ ok: boolean; error?: string }> | void;
}

/** Live card for one ACP-backed local agent call (progress, tools, plan, controls). */
export function AgentActivityCard({ activity, onControl }: Props) {
  const [steerText, setSteerText] = useState("");
  const [busy, setBusy] = useState(false);
  const active = agentActivityIsActive(activity);
  const messages = activity.blocks.filter((block) => block.kind === "message");
  const thoughts = activity.blocks.filter((block) => block.kind === "thought");
  const permissions = Object.values(activity.permissions);

  async function send(action: AgentControlActionRequest): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await onControl(action);
    } finally {
      setBusy(false);
    }
  }

  const statusLabel =
    activity.status === "waiting_permission"
      ? "Waiting for permission"
      : activity.status === "cancelling"
        ? "Stopping…"
        : activity.status === "completed"
          ? "Finished"
          : activity.status === "failed"
            ? "Failed"
            : activity.status === "cancelled"
              ? "Stopped"
              : activity.status === "starting"
                ? "Starting…"
                : "Working";

  return (
    <section className="agentActivityCard" aria-label={`${agentActivityLabel(activity)} agent activity`}>
      <header className="agentActivityHead">
        <span className="agentActivityName">{agentActivityLabel(activity)}</span>
        <span className={`agentActivityStatus status-${activity.status}`}>{statusLabel}</span>
        {activity.runtime === "acp" ? <span className="agentActivityRuntime">ACP</span> : null}
        {active ? (
          <button
            type="button"
            className="agentActivityStop"
            disabled={busy}
            onClick={() => void send({ type: "cancel" })}
          >
            Stop agent
          </button>
        ) : null}
      </header>

      {thoughts.length > 0 ? (
        <details className="agentActivityThoughts">
          <summary>Thoughts ({thoughts.length})</summary>
          {thoughts.map((block) => (
            <p key={`${block.id}-${block.kind}`}>{block.text}</p>
          ))}
        </details>
      ) : null}

      {messages.map((block) => (
        <p className="agentActivityText" key={`${block.id}-${block.kind}`}>
          {block.text}
        </p>
      ))}

      {activity.plan.length > 0 ? (
        <ol className="agentActivityPlan">
          {activity.plan.map((entry, index) => (
            <li key={`${index}-${entry.content}`} data-status={entry.status}>
              <span className="agentPlanMark">
                {entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "•" : "○"}
              </span>
              {entry.content}
            </li>
          ))}
        </ol>
      ) : null}

      {activity.tools.length > 0 ? (
        <ul className="agentActivityTools">
          {activity.tools.map((tool) => (
            <li key={tool.id}>
              <details>
                <summary>
                  <span className={`agentToolStatus status-${tool.status}`}>{tool.status || "pending"}</span>
                  <span className="agentToolTitle">{tool.title}</span>
                  {tool.kind ? <span className="agentToolKind">{tool.kind}</span> : null}
                </summary>
                {tool.locations?.length ? (
                  <div className="agentToolLocations">{tool.locations.join(", ")}</div>
                ) : null}
                {tool.content ? <pre className="agentToolOutput">{tool.content}</pre> : null}
              </details>
            </li>
          ))}
        </ul>
      ) : null}

      {activity.usage ? (
        <div className="agentActivityUsage">
          Context {activity.usage.used.toLocaleString()} / {activity.usage.size.toLocaleString()} tokens
          {activity.usage.costAmount
            ? ` · ${activity.usage.costAmount} ${activity.usage.costCurrency ?? ""}`
            : ""}
        </div>
      ) : null}

      {permissions.map((permission) => {
        const allowOption = permission.options.find((option) => option.kind === "allow_once");
        const denyOption =
          permission.options.find((option) => option.kind === "reject_once") ??
          permission.options.find((option) => option.kind === "reject_always");
        return (
          <div
            className="agentPermission"
            role="group"
            aria-label="Agent permission request"
            key={permission.approvalId}
          >
            <div className="agentPermissionTitle">{permission.title}</div>
            <div className="agentPermissionRisk">{permission.risk}</div>
            <div className="agentPermissionActions">
              <button
                type="button"
                className="agentPermissionAllow"
                disabled={busy || !allowOption}
                onClick={() =>
                  void send({
                    type: "permission_decision",
                    approval_id: permission.approvalId,
                    decision: "allow",
                  })
                }
              >
                {allowOption?.name ?? "Allow once"}
              </button>
              <button
                type="button"
                className="agentPermissionDeny"
                disabled={busy}
                onClick={() =>
                  void send({
                    type: "permission_decision",
                    approval_id: permission.approvalId,
                    decision: "deny",
                  })
                }
              >
                {denyOption?.name ?? "Deny"}
              </button>
            </div>
          </div>
        );
      })}

      {activity.permissionOutcome && active ? (
        <div className="agentPermissionOutcome">Permission: {activity.permissionOutcome}</div>
      ) : null}

      {active && activity.canSteer ? (
        <form
          className="agentSteer"
          onSubmit={(event) => {
            event.preventDefault();
            const text = steerText.trim();
            if (!text) return;
            void send({ type: "steer", text });
            setSteerText("");
          }}
        >
          <input
            type="text"
            value={steerText}
            onChange={(event) => setSteerText(event.target.value)}
            placeholder="Steer this agent…"
            aria-label="Steer this agent"
          />
          <button type="submit" disabled={busy || !steerText.trim()}>
            Steer
          </button>
        </form>
      ) : null}

      {activity.lastSteer ? (
        <div className="agentSteerResult">
          {activity.lastSteer.ok
            ? "Guidance sent to the running agent."
            : activity.lastSteer.outcome === "unsupported"
              ? "This agent cannot be steered mid-task; queue a message or stop it."
              : activity.lastSteer.message ?? "Steering was not applied."}
        </div>
      ) : null}

      {activity.statusMessage && !active ? (
        <div className="agentActivityEnd">{activity.statusMessage}</div>
      ) : null}
    </section>
  );
}
