import { useEffect, useState } from "react";
import {
  MEMORY_RETENTION_MS,
  type ApiMemoryBatch,
  type ApiMemoryBatchChange,
  type ApiMemoryBatchReceipt,
} from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { serverNow } from "@/lib/deck";
import { Icon } from "./Icon";
import { useOffline } from "./deck/parts";

/** What to say after Undo when some memories changed again since. */
export function keptText(kept: number): string {
  if (kept === 0) return "";
  return kept === 1
    ? "1 change stayed. It changed again later."
    : `${kept} changes stayed. They changed again later.`;
}

function Line({ sign, label, text }: { sign: string; label: string; text: string | undefined }) {
  return (
    <p className={sign === "+" ? "memoryLine" : "memoryLine isOld"}>
      <span aria-hidden="true">{sign}</span>
      <span className="srOnly">{label}: </span>
      <span>{text ?? "No longer stored"}</span>
    </p>
  );
}

function Change({ change, undone }: { change: ApiMemoryBatchChange; undone: boolean }) {
  const quotes = change.evidence.flatMap((item) => (item.quote ? [item.quote] : []));
  return (
    <li>
      {change.action === "added" ? null : (
        <Line
          sign="−"
          label={change.action === "removed" ? "Removed" : "Before"}
          text={change.previous?.text}
        />
      )}
      {change.action === "removed" ? null : (
        <Line
          sign="+"
          label={change.action === "added" ? "Added" : "Now"}
          text={change.memory?.text}
        />
      )}
      <small>
        {quotes.length > 0
          ? `You wrote: ${quotes.map((quote) => `“${quote}”`).join(" ")}`
          : "The message was deleted."}
        {change.current || undone ? null : " · Changed again later"}
      </small>
    </li>
  );
}

/** What one batch changed, old text and new, with the owner's words behind it. */
/** Undo also stops the bot from saving the same facts by itself. */
export function undoNote(name: string): string {
  return `After Undo, ${name} will not save these again unless you ask.`;
}

export function MemoryChanges({ botId, batchId }: { botId: string; batchId: string }) {
  const store = useAppStore();
  const [batch, setBatch] = useState<ApiMemoryBatch | string | null>(null);
  useEffect(() => {
    let left = false;
    setBatch(null);
    void store.loadMemoryBatch(botId, batchId).then((next) => {
      if (!left) setBatch(next);
    });
    return () => {
      left = true;
    };
  }, [store, botId, batchId]);

  if (batch === null) return <p className="memoryChanges">Loading…</p>;
  if (typeof batch === "string") {
    return (
      <p className="memoryChanges" role="alert">
        {batch}
      </p>
    );
  }
  return (
    <ul className="memoryChanges" aria-label="Memory changes">
      {batch.changes.map((change) => (
        <Change
          key={change.memory?.id ?? change.previous?.id}
          change={change}
          undone={batch.undoneAt !== null}
        />
      ))}
    </ul>
  );
}

/** One line in a chat the bot learned from later. Drawn from the app's record. */
export function MemoryNotice({ bot, receipt }: { bot: Bot; receipt: ApiMemoryBatchReceipt }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // The old texts are deleted after this time, so nothing could come back.
  const canUndo =
    !receipt.undone && serverNow(state, Date.now()) - receipt.at < MEMORY_RETENTION_MS;

  async function undo(): Promise<void> {
    setBusy(true);
    const result = await store.undoMemoryBatch(bot.id, receipt.batchId);
    setMessage(typeof result === "string" ? result : keptText(result));
    setOpen(false);
    setBusy(false);
  }

  return (
    <div className="memoryNotice" data-memory-batch={receipt.batchId}>
      <div className="soulNotice">
        <Icon name="edit" size={13} />
        <span
          className="soulNoticeText"
          title={message || receipt.text}
          role={message ? "status" : undefined}
        >
          {message || (
            <>
              <b>{receipt.undone ? "Memory change undone" : "Memory updated"}</b>{" "}
              {receipt.undone ? <s>{receipt.text}</s> : receipt.text}
            </>
          )}
        </span>
        {canUndo ? (
          <button
            type="button"
            aria-label={`Undo the memory change: ${receipt.text}`}
            disabled={busy || offline}
            onClick={() => void undo()}
          >
            Undo
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`${open ? "Hide" : "View"} the memory change: ${receipt.text}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide" : "View"}
        </button>
      </div>
      {canUndo ? <small className="memoryUndoNote">{undoNote(bot.name)}</small> : null}
      {open ? <MemoryChanges botId={bot.id} batchId={receipt.batchId} /> : null}
    </div>
  );
}
