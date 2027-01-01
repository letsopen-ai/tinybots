import { useEffect, useRef, useState } from "react";
import {
  isTerminalWorkState,
  type ApiWorkControlAction,
  type WorkMessageMode,
} from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { selectWorksV2, serverNow } from "@/lib/deck";
import { PASTE_CUT_NOTE, usePasteLimit } from "@/lib/paste-limit";
import { agoLabel } from "@/lib/when";
import { cn } from "@/lib/utils";
import { Icon } from "../Icon";
import { Markdown } from "../Markdown";
import { AgentActivityCard } from "../AgentActivityCard";
import { isOffline, useNow } from "./parts";
import { SwitchAgent } from "./SwitchAgent";
import {
  executorLabel,
  workDurationLabel,
  workMachineLabel,
  workNeedsInbox,
  workRoundsText,
  workStallText,
  workStateLabel,
} from "./work-format";

interface GuidanceFeedback {
  kind: "info" | "waiting" | "error";
  text: string;
}

/**
 * Work thread drawer/view: lazy-loads thread history + Work messages, shows
 * executor/fallback metadata, honest `waiting_behind`, Pause/Resume/Stop, and
 * the owner guidance composer (`Send` = `next_step`, `Interrupt` = `now`).
 */
export function WorkThreadDrawer({
  botId,
  workId,
  focusGuidance,
}: {
  botId: string;
  workId: string;
  focusGuidance?: boolean;
}) {
  const state = useAppState();
  const store = useAppStore();
  const offline = isOffline(state);
  const now = serverNow(state, useNow(1000));
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const { pasteCut, pasteProps } = usePasteLimit(draft);
  const [sendingMode, setSendingMode] = useState<WorkMessageMode | null>(null);
  const [controlBusy, setControlBusy] = useState<ApiWorkControlAction | "delete" | null>(null);
  const [feedback, setFeedback] = useState<GuidanceFeedback | null>(null);
  const [switching, setSwitching] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const deck = state.decks?.[botId];
  const work = selectWorksV2(state, botId).all.find((candidate) => candidate.id === workId) ?? null;
  const workMessages = deck?.workMessages[workId] ?? [];
  const workJobs = deck?.workJobs[workId] ?? [];
  const threadSession = work
    ? state.sessions.find((session) => session.id === work.threadSessionId) ?? null
    : null;

  useEffect(() => {
    let active = true;
    setLoading(true);
    void store.loadWorkDetail(botId, workId).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [store, botId, workId]);

  useEffect(() => {
    if (focusGuidance) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [focusGuidance, workId]);

  if (!work && loading) {
    return (
      <div className="wkDrawer">
        <p className="dkEmpty">Loading Work…</p>
      </div>
    );
  }

  if (!work) {
    return (
      <div className="wkDrawer">
        <p className="dkEmpty">This Work is no longer available.</p>
      </div>
    );
  }

  const terminal = isTerminalWorkState(work.state);
  const machine = workMachineLabel(work, state.machines);
  const needsInbox = workNeedsInbox(work);
  const stall = work.stalled ? workStallText(work.stalled, now) : null;
  const canResume = work.state === "paused" || work.stalled?.reason === "no_run";
  const canSwitch =
    work.state === "queued" ||
    work.state === "running" ||
    work.state === "paused" ||
    work.state === "stopped";
  const duration = stall ? null : workDurationLabel(work, now);
  const switchedFrom =
    work.switchedFrom ??
    workJobs.find((job) => job.state === "limit_hit" && job.agentId !== work.executor)?.agentId ??
    null;

  async function send(mode: WorkMessageMode): Promise<void> {
    const text = draft.trim();
    if (!text || sendingMode !== null || offline) return;
    setSendingMode(mode);
    setFeedback(null);
    const result = await store.sendWorkMessage(botId, workId, text, mode);
    setSendingMode(null);
    if (!result.ok) {
      setFeedback({ kind: "error", text: result.error ?? "Could not send guidance." });
      return;
    }
    setDraft("");
    if (result.waitingBehind) {
      setFeedback({
        kind: "waiting",
        text: `Waiting behind ${result.waitingBehind}. Your guidance will be read next.`,
      });
    } else if (result.status === "restarted") {
      setFeedback({ kind: "info", text: "Interrupted current step and restarted with your guidance." });
    } else if (result.status === "reopened") {
      setFeedback({ kind: "info", text: "Reopened Work with your follow-up." });
    } else if (result.status === "queued") {
      setFeedback({ kind: "info", text: "Queued your guidance for this Work." });
    } else {
      setFeedback({ kind: "info", text: "Sent — will be read at the next step." });
    }
  }

  async function runControl(action: ApiWorkControlAction): Promise<void> {
    if (controlBusy !== null || offline) return;
    setControlBusy(action);
    setFeedback(null);
    const result = await store.controlWork(botId, workId, action);
    setControlBusy(null);
    if (!result.ok) {
      setFeedback({ kind: "error", text: result.error ?? "Could not update Work." });
    } else if (action === "resume" && result.work?.state === "queued") {
      setFeedback({ kind: "info", text: "This Work is next in line. It goes on when a place is free." });
    }
  }

  async function remove(): Promise<void> {
    if (controlBusy !== null || offline) return;
    setControlBusy("delete");
    const deleted = await store.deleteWork(botId, workId);
    setControlBusy(null);
    if (deleted) {
      store.closeModal();
    } else {
      setFeedback({ kind: "error", text: "Could not delete Work." });
    }
  }

  function handleInInbox(): void {
    store.closeModal();
    store.openDeck(botId);
    requestAnimationFrame(() => {
      document.getElementById("dk-inbox")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
  }

  const threadMessages = threadSession?.messages ?? [];

  return (
    <div className="wkDrawer" data-work-id={work.id}>
      <div className="wkMetaBar">
        <div className="wkMetaPills">
          <span className={cn("wkStateBadge", `is-${stall ? "needs_you" : work.state}`)}>
            {work.state === "running" && !stall ? <i className="workingDot" aria-hidden="true" /> : null}
            {stall?.label ?? workStateLabel(work.state, work.needs)}
          </span>
          <span className="wkExecBadge">{executorLabel(work.executor)}</span>
          {machine ? (
            <span className="wkMachineBadge" title="Computer">
              {machine}
            </span>
          ) : null}
          {switchedFrom ? (
            <span className="wkSwitchNote">Switched from {executorLabel(switchedFrom)}</span>
          ) : null}
          {workRoundsText(work) ? (
            <span className="wkMetaStat">{workRoundsText(work)}</span>
          ) : null}
          {duration ? <span className="wkMetaStat dkNum">{duration}</span> : null}
        </div>
        <div className="wkMetaActions">
          {needsInbox ? (
            <button type="button" className="pill primary small" onClick={handleInInbox}>
              Handle in Inbox ↑
            </button>
          ) : !terminal ? (
            <>
              <button
                type="button"
                className="pill small"
                disabled={offline || controlBusy !== null}
                onClick={() => void runControl(canResume ? "resume" : "pause")}
              >
                <Icon name={canResume ? "play" : "pause"} size={14} />
                {canResume ? "Resume" : "Pause"}
              </button>
              <button
                type="button"
                className="pill small"
                disabled={offline || controlBusy !== null}
                onClick={() => void runControl("stop")}
              >
                <Icon name="stop" size={13} />
                Stop
              </button>
            </>
          ) : (
            <button
              type="button"
              className="pill small"
              disabled={offline || controlBusy !== null}
              onClick={() => void remove()}
            >
              Delete
            </button>
          )}
          {canSwitch ? (
            <button
              type="button"
              className="pill small"
              aria-expanded={switching}
              disabled={offline || controlBusy !== null}
              onClick={() => {
                setFeedback(null);
                setSwitching(!switching);
              }}
            >
              Switch agent
            </button>
          ) : null}
          {work.originSessionId ? (
            <button
              type="button"
              className="dkText"
              onClick={() => {
                store.closeModal();
                store.selectSession(work.originSessionId!);
              }}
            >
              Origin chat
            </button>
          ) : null}
        </div>
      </div>

      {canSwitch && switching ? (
        <SwitchAgent
          work={work}
          now={now}
          onClose={() => setSwitching(false)}
          onDone={(text) => {
            setSwitching(false);
            setFeedback({ kind: "info", text });
          }}
        />
      ) : null}

      <div className="wkBrief">
        <small>Brief</small>
        <p>{work.brief}</p>
      </div>

      {work.state === "needs_you" && work.needs === "question" ? (
        <div className="wkNotice isQuestion" role="status">
          <b>Waiting for your answer.</b> Reply below to continue this Work.
        </div>
      ) : null}

      <div className="wkTimeline" role="log" aria-label={`Thread for ${work.title}`}>
        {loading && threadMessages.length === 0 && workMessages.length === 0 ? (
          <p className="dkEmpty">Loading thread…</p>
        ) : threadMessages.length === 0 && workMessages.length === 0 && !work.resultSummary ? (
          <p className="dkEmpty">No thread messages yet.</p>
        ) : (
          <>
            {threadMessages.map((msg) => (
              <div key={msg.id} className={cn("wkBubble", msg.role === "user" && "isUser")}>
                <small>{msg.role === "user" ? "Task / guidance" : "Work update"}</small>
                <div className="wkBubbleText">
                  {msg.role === "assistant" ? <Markdown text={msg.text} /> : msg.text}
                </div>
              </div>
            ))}
            {Object.values(threadSession?.agentActivities ?? {}).map((activity) => (
              <div key={`agent-${activity.callId}`} className="wkAgentActivity">
                <AgentActivityCard
                  botId={botId}
                  activity={activity}
                  onControl={(action) => store.agentControl(botId, activity.callId, action)}
                />
              </div>
            ))}
            {workMessages.length > 0 ? (
              <div className="wkGuidanceList" aria-label="Guidance log">
                <small className="wkGroupLabel">Guidance messages</small>
                {workMessages.map((msg) => (
                  <div key={msg.id} className="wkGuidanceItem">
                    <div className="wkGuidanceTop">
                      <b>{msg.author === "owner" ? "You" : "Main chat"}</b>
                      <span className="dkTag">
                        {msg.mode === "now" ? "Interrupt" : "Next step"}
                      </span>
                      <span className={cn("wkMsgStatus", `is-${msg.status}`)}>{msg.status}</span>
                      <small className="wkWhen">{agoLabel(msg.createdAt, now)}</small>
                    </div>
                    <p>{msg.text}</p>
                  </div>
                ))}
              </div>
            ) : null}
            {work.resultSummary && threadMessages.length === 0 ? (
              <div className="wkBubble">
                <small>Result</small>
                <div className="wkBubbleText">{work.resultSummary}</div>
              </div>
            ) : null}
          </>
        )}
      </div>

      {feedback ? (
        <p
          className={cn(
            "wkFeedback",
            feedback.kind === "error" && "isError",
            feedback.kind === "waiting" && "isWaiting",
          )}
          role={feedback.kind === "error" ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      ) : null}

      <form
        className="wkGuidanceBox"
        onSubmit={(event) => {
          event.preventDefault();
          void send("next_step");
        }}
      >
        <label className="srOnly" htmlFor={`wk-guidance-${work.id}`}>
          Guidance for {work.title}
        </label>
        <textarea
          id={`wk-guidance-${work.id}`}
          ref={inputRef}
          rows={2}
          {...pasteProps}
          value={draft}
          disabled={offline || sendingMode !== null}
          placeholder={
            work.state === "needs_you" && work.needs === "question"
              ? "Answer the question to continue…"
              : terminal
                ? "Send a follow-up to reopen this Work…"
                : "Send guidance for the next step…"
          }
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send("next_step");
            }
          }}
        />
        {pasteCut ? (
          <p className="wkFeedback isWaiting" role="status">
            {PASTE_CUT_NOTE}
          </p>
        ) : null}
        <div className="wkGuidanceFoot">
          <small className="wkPasskeyWarn">
            Guidance is text only — never a Passkey approval.
          </small>
          <div className="wkGuidanceBtns">
            {!terminal ? (
              <button
                type="button"
                className="pill small"
                disabled={offline || sendingMode !== null || !draft.trim()}
                onClick={() => void send("now")}
              >
                <Icon name="zap" size={14} />
                {sendingMode === "now" ? "Interrupting…" : "Interrupt"}
              </button>
            ) : null}
            <button
              type="submit"
              className="pill primary small"
              disabled={offline || sendingMode !== null || !draft.trim()}
            >
              {sendingMode === "next_step" ? "Sending…" : "Send"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
