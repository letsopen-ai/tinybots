import type { ApiWorkV2 } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { serverNow } from "@/lib/deck";
import { cn } from "@/lib/utils";
import { AgentLogo, agentToneKey } from "./AgentLogo";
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
 * Surfaces title, state, executor/machine meta, elapsed/summary, `[View Work]`, and `[Follow up]`.
 */
export function WorkResultCard({ work }: { work: ApiWorkV2 }) {
  const state = useAppState();
  const store = useAppStore();
  const now = serverNow(state, useNow(1000, work.state === "running"));
  const duration = workDurationLabel(work, now);
  const machine = workMachineLabel(work, state.machines);
  const executor = executorLabel(work.executor);
  const switchedFrom = work.switchedFrom ? executorLabel(work.switchedFrom) : null;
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
        <span className={cn("wkStateBadge", `is-${look}`)}>
          {look === "running" ? <i className="workingDot" aria-hidden="true" /> : null}
          {stall?.label ?? workStateLabel(work.state, work.needs)}
        </span>
        <b className="wkCardTitle">{work.title}</b>
      </div>
      <div className="wkCardMeta">
        <span className="wkMetaFacts">
          <span className="wkMetaPair">
            <span className={cn("wkMetaItem wkMetaExec", `is-${agentToneKey(work.executor)}`)}>
              <AgentLogo executor={work.executor} size={13} className="wkMetaIcon" />
              <span className="wkMetaText" title={`Agent: ${executor}`}>
                {executor}
              </span>
            </span>
            {machine || switchedFrom ? <span className="wkMetaSep" aria-hidden="true">·</span> : null}
          </span>
          {machine ? (
            <span className="wkMetaPair">
              <span className="wkMetaItem wkMetaMachine">
                <Icon name="laptop" size={13} className="wkMetaIcon" />
                <span className="wkMetaText" title={`Computer: ${machine}`}>
                  {machine}
                </span>
              </span>
              {switchedFrom ? <span className="wkMetaSep" aria-hidden="true">·</span> : null}
            </span>
          ) : null}
          {switchedFrom ? (
            <span className="wkMetaPair">
              <span className="wkMetaItem wkMetaNote" title={`Switched from ${switchedFrom}`}>
                Switched
              </span>
            </span>
          ) : null}
        </span>
        {duration && !stall ? <span className="wkMetaTime dkNum">{duration}</span> : null}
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
