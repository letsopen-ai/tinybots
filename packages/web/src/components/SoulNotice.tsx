import { useState } from "react";
import type { ApiSoulReceipt } from "@tinybots/protocol";
import { useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { Icon } from "./Icon";
import { useOffline } from "./deck/parts";

/** Real approvals and access live in Settings, whatever a soul says. */
export const POLICY_NOTE = "Text only: approvals and access did not change.";

/** One line in the chat where the bot changed its own soul. Drawn from the app's record. */
export function SoulNotice({ bot, receipt }: { bot: Bot; receipt: ApiSoulReceipt }) {
  const store = useAppStore();
  const offline = useOffline();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A version number is never used twice, so this is the soul the bot has now.
  const canUndo = !receipt.undone && receipt.soulVersion === bot.soulVersion;

  async function undo(): Promise<void> {
    setBusy(true);
    setProblem(await store.undoSoulChange(bot.id, receipt.changeId));
    setBusy(false);
  }

  return (
    <div className="soulNotice" data-soul-change={receipt.changeId}>
      <Icon name="edit" size={13} />
      <span className="soulNoticeText" title={receipt.policy ? `${receipt.text} · ${POLICY_NOTE}` : receipt.text} role={problem ? "alert" : undefined}>
        {problem ?? (
          <>
            <b>{receipt.undone ? "Soul change undone" : "Soul updated"}</b>{" "}
            {receipt.undone ? <s>{receipt.text}</s> : receipt.text}
            {receipt.policy && !receipt.undone ? ` · ${POLICY_NOTE}` : null}
          </>
        )}
      </span>
      {canUndo ? (
        <button
          type="button"
          aria-label={`Undo the soul change: ${receipt.text}`}
          disabled={busy || offline}
          onClick={() => void undo()}
        >
          Undo
        </button>
      ) : null}
      <button
        type="button"
        aria-label="View soul history"
        onClick={() => store.openBots("bot", bot.id, "identity", { soulHistory: true })}
      >
        View
      </button>
    </div>
  );
}
