import { useState } from "react";
import type { ApiWorkControlResult, ApiWorkV2 } from "@tinybots/protocol";
import { useAppStore } from "@/lib/AppContext";
import { useOffline } from "./parts";

/**
 * What the owner can do about a stuck Work. Only a lost run has Resume: a Work
 * that waits for the owner goes on with their answer, approval or secret.
 */
export function StalledWorkActions({
  work,
  onDone,
}: {
  work: ApiWorkV2;
  /** After Resume or Dismiss worked. This component may be gone by then. */
  onDone?: (text: string) => void;
}) {
  const store = useAppStore();
  const offline = useOffline();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stalled = work.stalled;
  if (!stalled) return null;
  const question = stalled.reason === "question";
  const resumable = stalled.reason === "no_run";

  async function act(done: string, call: () => Promise<ApiWorkControlResult>): Promise<void> {
    if (busy || offline) return;
    setBusy(true);
    setError(null);
    const result = await call();
    setBusy(false);
    if (result.ok) onDone?.(`${done} ${work.title}`);
    else setError(result.error ?? "Could not update Work.");
  }

  return (
    <>
      <div className="wkCardActions">
        {resumable ? (
          <button
            type="button"
            className="pill primary small"
            aria-label={`Resume ${work.title}`}
            disabled={offline || busy}
            onClick={() =>
              void act("Resumed", () => store.controlWork(work.botId, work.id, "resume"))
            }
          >
            Resume
          </button>
        ) : null}
        <button
          type="button"
          className={resumable ? "pill small" : "pill primary small"}
          aria-label={`${question ? "Answer" : "Open"} ${work.title}`}
          onClick={() =>
            store.openWorkThread(work.botId, work.id, question ? { focusGuidance: true } : undefined)
          }
        >
          {question ? "Answer" : "Open"}
        </button>
        <button
          type="button"
          className="dkText"
          aria-label={`Dismiss ${work.title}`}
          disabled={offline || busy}
          onClick={() =>
            void act("Dismissed", () =>
              store.dismissWorkStall(work.botId, work.id, stalled.since),
            )
          }
        >
          Dismiss
        </button>
      </div>
      {error ? (
        <p className="dkError" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
