import { useEffect, useState } from "react";
import {
  API_DREAM_REFUSALS,
  type ApiDreamFailure,
  type ApiDreamRefusal,
  type ApiDreamStatus,
} from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { serverNow } from "@/lib/deck";
import { momentLabel } from "@/lib/when";

const FAILED: Record<Exclude<ApiDreamFailure, "daily_limit">, string> = {
  model_not_ready: "the model was not ready",
  model_failed: "the model did not answer",
  memory_changed: "memory changed at the same time",
  other: "it stopped before the end",
};

const REFUSED: Record<ApiDreamRefusal, string> = {
  quote: "without your exact words",
  date: "with a date or number you did not write",
  secret: "that looked like a secret",
  too_long: "too long",
  protected: "to a memory only you can change",
  policy: "to your bot's soul about approvals or access",
  forgotten: "you had forgotten",
  duplicate: "already saved",
  full: "because memory is full",
  too_many: "over the limit for one time",
  format: "it could not read",
};

/** What the owner should know about the last Dream: it failed, it paused, or it left something out. */
export function DreamStatus({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const [status, setStatus] = useState<ApiDreamStatus | null>(null);
  useEffect(() => {
    let left = false;
    setStatus(null);
    if (!bot.autoMemory) return;
    void store.loadDreamStatus(bot.id).then((next) => {
      if (!left) setStatus(next);
    });
    return () => {
      left = true;
    };
  }, [store, bot.id, bot.autoMemory]);

  if (!bot.autoMemory || !status) return null;
  const now = serverNow(state, Date.now());
  const { failure, refused } = status;
  if (failure) {
    const at = momentLabel(failure.at, now);
    const next =
      failure.nextAt === null
        ? "It tries again after your next message."
        : failure.nextAt <= now
          ? "It tries again soon."
          : `Next try: ${momentLabel(failure.nextAt, now)}.`;
    return (
      <p className="botPageStatus" role="status">
        {failure.reason === "daily_limit"
          ? `Dream is paused: the daily usage limit was reached (${at}). `
          : `Last Dream failed (${at}): ${FAILED[failure.reason] ?? FAILED.other}. `}
        {next}
      </p>
    );
  }
  if (!refused) return null;
  const parts = API_DREAM_REFUSALS.flatMap((reason) => {
    const count = refused.reasons[reason] ?? 0;
    return count > 0 ? [{ count, text: `${count} ${REFUSED[reason]}` }] : [];
  });
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  if (total === 0) return null;
  return (
    <p className="botPageStatus" role="status">
      {`Last Dream (${momentLabel(refused.at, now)}) left out ${total} ${
        total === 1 ? "change" : "changes"
      }: ${parts.map((part) => part.text).join(", ")}.`}
    </p>
  );
}
