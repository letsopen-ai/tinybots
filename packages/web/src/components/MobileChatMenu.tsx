import { useEffect } from "react";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { sessionAwaitingSecret } from "@/lib/api";
import { sessionAwaitingApproval } from "@/lib/approvals";
import { selectOutputs, selectWorksV2, serverNow } from "@/lib/deck";
import { getActiveBot, getActiveSession } from "@/lib/store";
import { cn } from "@/lib/utils";
import { agoLabel } from "@/lib/when";
import { useNow } from "./deck/parts";
import {
  workDurationLabel,
  workFinishedLabel,
  workStallText,
  workStateLabel,
} from "./deck/work-format";
import { ArchiveChatConfirmDialog, useArchiveChat } from "./ArchiveChatConfirm";
import { Icon } from "./Icon";

export function MobileChatMenu({ onClose }: { onClose: () => void }) {
  const state = useAppState();
  const store = useAppStore();
  const bot = getActiveBot(state);
  const session = getActiveSession(state);
  const archive = useArchiveChat({ session, onArchived: onClose });
  const works = selectWorksV2(state, bot.id);
  const outputs = selectOutputs(state, bot.id);
  const active = works.active.filter((work) => work.originSessionId === session.id);
  const finished = works.finished.filter((work) => work.originSessionId === session.id);
  const hasWorks = active.length > 0 || finished.length > 0;
  const artifacts = outputs.items
    .filter((item) => item.sessionId === session.id)
    .filter((item) => item.type === "artifact")
    .sort((a, b) => b.createdAt - a.createdAt);
  const running = active.some((work) => work.state === "running");
  const now = serverNow(state, useNow(running ? 1000 : 15_000));

  useEffect(() => {
    if (!outputs.loaded) void store.loadOutputs(bot.id);
  }, [store, bot.id, outputs.loaded]);

  useEffect(() => {
    if (!works.loaded) void store.loadWorks(bot.id);
  }, [store, bot.id, works.loaded]);

  return (
    <section id="mobile-chat-menu" aria-label="Current chat" className="mh-menu">
      <div className="mh-menu-title">
        <b>{session.title}</b>
        <small>Current chat · {bot.name}</small>
        {sessionAwaitingApproval(session, now) || sessionAwaitingSecret(session, now) ? (
          <span className="wkStateBadge is-needs_you">Needs you</span>
        ) : null}
      </div>
      {hasWorks ? (
        <section>
          <h3>Work in this chat</h3>
          {active.map((work) => {
            const stall = work.stalled && workStallText(work.stalled, now);
            const warning = stall || work.state === "needs_you";
            const dot = work.state === "running" ? "workingDot" : "mh-muted";
            const duration = workDurationLabel(work, now);
            return (
              <button
                key={work.id}
                type="button"
                onClick={() => {
                  onClose();
                  store.openWorkThread(bot.id, work.id);
                }}
              >
                <span aria-hidden="true" className={warning ? "mh-warning" : dot} />
                <span className="mh-title">{work.title}</span>
                <small>{stall?.label ?? workStateLabel(work.state, work.needs)}</small>
                {duration ? <small>{duration}</small> : null}
              </button>
            );
          })}
          {finished.map((work) => {
            const duration = workDurationLabel(work, now);
            const completed = workFinishedLabel(work, now);
            const meta = [completed, duration].filter(Boolean).join(" · ");
            return (
              <button
                key={work.id}
                type="button"
                onClick={() => {
                  onClose();
                  store.openWorkThread(bot.id, work.id);
                }}
              >
                <span
                  aria-hidden="true"
                  className={work.state === "failed" ? "mh-warning" : "mh-muted"}
                />
                <span className="grow">
                  <span className="mh-title">{work.title}</span>
                  <small className="mh-meta">
                    <span className={cn("wkStateBadge", `is-${work.state}`)}>
                      {workStateLabel(work.state, work.needs)}
                    </span>
                    {meta ? <span>{meta}</span> : null}
                  </small>
                </span>
              </button>
            );
          })}
        </section>
      ) : null}
      {artifacts.length > 0 ? (
        <section>
          <h3>Artifacts from this chat</h3>
          {artifacts.map((item) => {
            const diagram = item.kind === "mermaid";
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onClose();
                  const message = document.getElementById(`thread-message-${item.messageId}`);
                  message?.scrollIntoView?.({ block: "center" });
                }}
              >
                <Icon name={diagram ? "model" : "note"} size={18} />
                <span className="grow">
                  <b className="mh-title">{item.title || "Untitled artifact"}</b>
                  <small className="mh-meta">
                    <span className="wkStateBadge">{diagram ? "Diagram" : "Interactive"}</span>
                    {agoLabel(item.createdAt, now)}
                  </small>
                </span>
              </button>
            );
          })}
        </section>
      ) : null}
      <div className="mh-actions">
        <button
          type="button"
          onClick={() => {
            onClose();
            store.openScreen({ name: "session" });
          }}
        >
          <Icon name="edit" size={18} /> Rename
        </button>
        <button
          type="button"
          className="mh-archive"
          disabled={archive.busy}
          onClick={() => archive.requestArchive()}
        >
          <Icon name="archive" size={18} /> Archive
        </button>
      </div>
      <ArchiveChatConfirmDialog
        isOpen={archive.confirmOpen}
        sessionTitle={session.title}
        tasks={archive.boundTasks}
        busy={archive.busy}
        onCancel={archive.cancelArchive}
        onConfirm={archive.confirmArchive}
      />
    </section>
  );
}
