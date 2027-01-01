import type { ApiWorkV2 } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { serverNow } from "@/lib/deck";
import { cn } from "@/lib/utils";
import { Icon } from "./Icon";
import { useNow } from "./deck/parts";
import { StalledWorkActions } from "./deck/StalledWorkActions";
import {
  executorLabel,
  workDurationLabel,
  workMachineLabel,
  workNeedsInbox,
  workStallText,
  workStateLabel,
} from "./deck/work-format";

/**
 * Compact result card shown in the origin chat for a background Work.
 * Surfaces title, state, executor, elapsed/summary, `[View Work]`, and `[Follow up]`.
 */
export function WorkResultCard({ work }: { work: ApiWorkV2 }) {
  const state = useAppState();
  const store = useAppStore();
  const now = serverNow(state, useNow(1000, work.state === "running"));
  const duration = workDurationLabel(work, now);
  const machine = workMachineLabel(work, state.machines);
  const needsInbox = workNeedsInbox(work);
  const stall = work.stalled ? workStallText(work.stalled, now) : null;
  const look = stall ? "needs_you" : work.state;
  const summary =
    stall?.detail ||
    work.resultSummary ||
    (work.state === "running"
      ? "Working in background…"
      : work.state === "queued"
        ? "Queued to start."
        : work.state === "paused"
          ? "Paused."
          : work.state === "needs_you"
            ? work.needs === "question"
              ? "Waiting for your answer."
              : "Waiting for you in Inbox."
            : work.state === "stopped"
              ? "Stopped."
              : work.state === "failed"
                ? "Did not finish."
                : "Done.");

  return (
    <article
      className={cn("wkCard", `is-${look}`)}
      data-work-card={work.id}
      aria-label={`Work: ${work.title}`}
    >
      <div className="wkCardHead">
        <span className="wkCardTitle grow">
          <span className={cn("wkStateBadge", `is-${look}`)}>
            {look === "running" ? <i className="workingDot" aria-hidden="true" /> : null}
            {stall?.label ?? workStateLabel(work.state, work.needs)}
          </span>
          <b>{work.title}</b>
        </span>
        <span className="wkCardMeta">
          <span className="wkExecBadge">{executorLabel(work.executor)}</span>
          {machine ? (
            <span className="wkMachineBadge" title="Computer">
              {machine}
            </span>
          ) : null}
          {work.switchedFrom ? <span className="wkSwitchNote">Switched</span> : null}
          {duration && !stall ? <span className="dkNum">{duration}</span> : null}
        </span>
      </div>
      <p className="wkCardSummary">{summary}</p>
      {stall ? (
        <StalledWorkActions work={work} />
      ) : (
        <div className="wkCardActions">
          <button
            type="button"
            className="pill small"
            onClick={() => store.openWorkThread(work.botId, work.id)}
          >
            View Work
          </button>
          <button
            type="button"
            className="pill small"
            onClick={() => store.openWorkThread(work.botId, work.id, { focusGuidance: true })}
          >
            Follow up
          </button>
          {needsInbox ? (
            <button
              type="button"
              className="dkText wkInboxLink"
              onClick={() => store.openDeck(work.botId)}
            >
              Handle in Inbox
              <Icon name="right" size={14} />
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
}
