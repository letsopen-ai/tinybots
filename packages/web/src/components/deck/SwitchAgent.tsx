import { useEffect, useState } from "react";
import type { ApiWorkSwitchOptions, ApiWorkV2, WorkLocalAgent } from "@tinybots/protocol";
import { useAppStore } from "@/lib/AppContext";
import { momentLabel } from "@/lib/when";
import { useOffline } from "./parts";
import { executorLabel } from "./work-format";

function blockedText(
  { blocked, resetAt }: ApiWorkSwitchOptions["agents"][number],
  now: number,
): string | null {
  if (blocked === "signed_out") return "Signed out";
  if (blocked === "not_installed") return "Not installed";
  if (blocked !== "limit") return null;
  // "Today at …" and "Tomorrow at …" stand inside a sentence here.
  return resetAt
    ? `Limit until ${momentLabel(resetAt, now).replace(/^To/, "to")}`
    : "Limit reached";
}

/** Lets the owner give a Work to another agent on its computer. */
export function SwitchAgent({
  work,
  now,
  onDone,
  onClose,
}: {
  work: ApiWorkV2;
  now: number;
  onDone: (text: string) => void;
  onClose: () => void;
}) {
  const store = useAppStore();
  const offline = useOffline();
  const [options, setOptions] = useState<ApiWorkSwitchOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { botId, id: workId } = work;

  useEffect(() => {
    let active = true;
    void store.loadWorkSwitchOptions(botId, workId).then((result) => {
      if (!active) return;
      if (typeof result === "string") setError(result);
      else setOptions(result);
    });
    return () => {
      active = false;
    };
  }, [store, botId, workId]);

  async function choose(agent: WorkLocalAgent): Promise<void> {
    if (busy || offline) return;
    setBusy(true);
    setError(null);
    const result = await store.switchWorkAgent(botId, workId, agent);
    setBusy(false);
    if (result.ok) onDone(`Switched to ${executorLabel(agent)}. This Work will start again.`);
    else setError(result.error ?? "Could not switch.");
  }

  return (
    <section className="wkSwitch" aria-label="Switch agent">
      <div className="wkSwitchTop">
        <b>{options?.computer ? `Switch agent on ${options.computer}` : "Switch agent"}</b>
        <button type="button" className="dkText" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
      {options && !options.problem ? (
        <>
          <p>
            {work.state === "running" ? "The current agent stops. The new one" : "It"} gets the work so
            far and starts right away.
          </p>
          <div className="wkSwitchAgents">
            {options.agents.map((item) => {
              const why = blockedText(item, now);
              return (
                <button
                  key={item.agent}
                  type="button"
                  className="pill small"
                  disabled={offline || busy || why !== null}
                  onClick={() => void choose(item.agent)}
                >
                  {executorLabel(item.agent)}
                  {why ? <small>{why}</small> : null}
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {options?.problem ? <p role="status">{options.problem}</p> : null}
      {!options && !error ? <p role="status">Loading agents…</p> : null}
      {error ? (
        <p className="dkError" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
