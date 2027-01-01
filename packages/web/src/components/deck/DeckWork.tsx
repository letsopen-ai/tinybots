import { useState } from "react";
import { type ApiWorkItem, type ApiWorkV2, workElapsedMs } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import {
  selectDeckRead,
  selectWork,
  selectWorksV2,
  serverNow,
  workActionText,
} from "@/lib/deck";
import { finishedLabel } from "@/lib/when";
import { cn } from "@/lib/utils";
import { formatElapsed } from "../ActivityPanel";
import { Icon } from "../Icon";
import { StalledWorkActions } from "./StalledWorkActions";
import { DeckBody, DeckSectionBox, useFocusNext, useMore, useNow, useOffline } from "./parts";
import {
  executorLabel,
  workDurationLabel,
  workMachineLabel,
  workNeedsInbox,
  workRoundsText,
  workStallText,
  workStateLabel,
} from "./work-format";

const FINISHED_ROWS = 3;
const FINISHED_V2_ROWS = 5;

/** Clock and step for legacy runs. No live region: a ticking clock must stay quiet. */
function RunLine({ item, retrying }: { item: ApiWorkItem; retrying: boolean }) {
  const state = useAppState();
  const now = useNow(1000, item.clockStartedAt !== null);
  const elapsed = workElapsedMs(item, serverNow(state, now));
  const clock = elapsed === null ? null : formatElapsed(elapsed);
  const step = item.state === "stopping" ? "Stopping…" : retrying ? "Retrying…" : workActionText(item);
  if (item.state === "paused") return <small>{clock ? `Paused at ${clock}` : "Paused"}</small>;
  return (
    <small>
      {clock ? <span className="dkNum">{clock}</span> : null}
      {clock && step ? " · " : null}
      {step ?? (clock ? null : "Working")}
    </small>
  );
}

function finishedText(item: ApiWorkItem): string {
  if (item.result) return item.result;
  if (item.state === "stopped") return "Stopped";
  return item.state === "failed" ? "Did not finish" : "Done";
}

function finishedV2Summary(item: ApiWorkV2): string {
  if (item.resultSummary) return item.resultSummary;
  if (item.state === "stopped") return "Stopped";
  return item.state === "failed" ? "Did not finish" : "Done";
}

function jumpToInbox(): void {
  const inbox = document.getElementById("dk-inbox");
  if (!inbox) return;
  inbox.scrollIntoView?.({ behavior: "smooth", block: "start" });
  const heading = inbox.querySelector<HTMLElement>("[data-focus='heading'], h3");
  heading?.focus({ preventScroll: true });
}

function DeckWorkV2({ bot, announce }: { bot: Bot; announce: (text: string) => void }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const hasRunning = selectWorksV2(state, bot.id).active.some((item) => item.state === "running");
  const now = serverNow(state, useNow(hasRunning ? 1000 : 60_000));
  const works = selectWorksV2(state, bot.id);
  const [root, focusNext] = useFocusNext<HTMLElement>();
  const [busyId, setBusyId] = useState<string | null>(null);
  const { shown, button } = useMore(works.finished, FINISHED_V2_ROWS);
  const isRunning = (item: ApiWorkV2): boolean => item.state === "running" && !item.stalled;
  const runningCount = works.active.filter(isRunning).length;

  async function control(item: ApiWorkV2, action: "pause" | "resume" | "stop"): Promise<void> {
    if (busyId || offline) return;
    setBusyId(item.id);
    const result = await store.controlWork(bot.id, item.id, action);
    setBusyId(null);
    if (result.ok) {
      announce(
        action === "pause"
          ? `Paused ${item.title}`
          : action === "resume"
            ? result.work?.state === "queued"
              ? `${item.title} goes on when a place is free`
              : `Resumed ${item.title}`
            : `Stopping ${item.title}`,
      );
      if (action === "stop") focusNext("heading");
    }
  }

  function stalledCard(item: ApiWorkV2) {
    const { label, detail } = workStallText(item.stalled!, now);
    return (
      <article
        className="wkStalled"
        key={item.id}
        data-work-id={item.id}
        aria-label={`${label}: ${item.title}`}
      >
        <span className="wkRowTop">
          <b>{item.title}</b>
          <span className="wkStateBadge is-needs_you">{label}</span>
        </span>
        <small>{detail}</small>
        <StalledWorkActions
          work={item}
          onDone={(text) => {
            announce(text);
            focusNext("heading");
          }}
        />
      </article>
    );
  }

  function activeRow(item: ApiWorkV2) {
    const paused = item.state === "paused";
    const needsInbox = workNeedsInbox(item);
    const duration = workDurationLabel(item, now);
    const machine = workMachineLabel(item, state.machines);
    return (
      <div
        className={cn("dkRow dkWorkRow", paused && "isPaused", item.state === "needs_you" && "isNeedsYou")}
        key={item.id}
        data-work-id={item.id}
      >
        <span
          className={cn(
            "workingDot",
            item.state !== "running" && "isStill",
            item.state === "needs_you" && "isWarn",
          )}
          aria-hidden="true"
        />
        <button
          type="button"
          className="grow dkOpen"
          onClick={() => store.openWorkThread(bot.id, item.id)}
        >
          <span className="wkRowTop">
            <b>{item.title}</b>
            <span className={cn("wkStateBadge", `is-${item.state}`)}>
              {workStateLabel(item.state, item.needs)}
            </span>
          </span>
          <small className="wkRowMeta">
            <span className="wkExecBadge">{executorLabel(item.executor)}</span>
            {machine ? (
              <span className="wkMachineBadge" title="Computer">
                {machine}
              </span>
            ) : null}
            {item.switchedFrom ? (
              <span className="wkSwitchNote">Switched from {executorLabel(item.switchedFrom)}</span>
            ) : null}
            {workRoundsText(item) ? <span>{workRoundsText(item)}</span> : null}
            {duration ? <span className="dkNum">{duration}</span> : null}
          </small>
        </button>
        {needsInbox ? (
          <button
            type="button"
            className="dkText wkInboxLink"
            onClick={jumpToInbox}
          >
            Handle in Inbox ↑
          </button>
        ) : (
          <>
            <button
              type="button"
              className="dkIcon"
              aria-label={`${paused ? "Resume" : "Pause"} ${item.title}`}
              disabled={offline || busyId === item.id}
              onClick={() => void control(item, paused ? "resume" : "pause")}
            >
              <Icon name={paused ? "play" : "pause"} size={17} />
            </button>
            <button
              type="button"
              className="dkIcon"
              aria-label={`Stop ${item.title}`}
              disabled={offline || busyId === item.id}
              onClick={() => void control(item, "stop")}
            >
              <Icon name="stop" size={16} />
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <DeckSectionBox
      icon="work"
      title="Work"
      className="dkWork"
      note={
        runningCount > 1
          ? `${runningCount} running`
          : works.active.length > 0
            ? `${works.active.length} active`
            : undefined
      }
      sectionRef={root}
    >
      <DeckBody
        read={selectDeckRead(state, bot.id, "works")}
        botId={bot.id}
        isEmpty={works.active.length + works.finished.length === 0}
        empty={`No Work yet. Ask ${bot.name} for a task below.`}
      >
        {works.active.length > 0 ? (
          <div className="dkRows">
            {works.active.filter((item) => item.stalled).map(stalledCard)}
            {works.active.filter((item) => !item.stalled).map(activeRow)}
          </div>
        ) : null}
        {shown.length > 0 ? (
          <div className="dkRows isPlain">
            {shown.map((item) => {
              const duration = workDurationLabel(item, now);
              const machine = workMachineLabel(item, state.machines);
              return (
                <button
                  type="button"
                  className="dkRow dkWorkRow"
                  key={item.id}
                  data-work-id={item.id}
                  onClick={() => store.openWorkThread(bot.id, item.id)}
                >
                  <span className={cn("dkTick", item.state !== "done" && "isOff")}>
                    <Icon
                      name={item.state === "done" ? "check" : item.state === "failed" ? "x" : "stop"}
                      size={item.state === "stopped" ? 13 : 18}
                    />
                  </span>
                  <span className="grow">
                    <span className="wkRowTop">
                      <b>{item.title}</b>
                      <span className="wkExecBadge">{executorLabel(item.executor)}</span>
                      {machine ? (
                        <span className="wkMachineBadge" title="Computer">
                          {machine}
                        </span>
                      ) : null}
                      {item.switchedFrom ? (
                        <span className="wkSwitchNote">
                          Switched from {executorLabel(item.switchedFrom)}
                        </span>
                      ) : null}
                    </span>
                    <small className="dkClamp">{finishedV2Summary(item)}</small>
                  </span>
                  <span className="wkRowRight">
                    {item.toolRounds > 0 ? (
                      <small className="dkWhen">
                        {item.toolRounds} {item.toolRounds === 1 ? "round" : "rounds"}
                      </small>
                    ) : null}
                    {duration ? <small className="dkWhen dkNum">{duration}</small> : null}
                    {item.finishedAt ? (
                      <small className="dkWhen">{finishedLabel(item.finishedAt, now)}</small>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
        {button}
      </DeckBody>
    </DeckSectionBox>
  );
}

/** For bots made before Work was on by default. They may never have had the choice. */
function TurnOnWork({
  bot,
  problem,
  onTurnOn,
}: {
  bot: Bot;
  problem: string | null;
  onTurnOn: () => void;
}) {
  const offline = useOffline();
  return (
    <div className="dkRow wkTurnOn">
      <span className="grow">
        <b>Let {bot.name} work in the background</b>
        <small>Longer tasks run on their own, and the chat stays free.</small>
        {problem ? (
          <small className="dkError" role="alert">
            {problem}
          </small>
        ) : null}
      </span>
      <button type="button" className="pill primary" disabled={offline} onClick={onTurnOn}>
        Turn on
      </button>
    </div>
  );
}

export function DeckWork({ bot, announce }: { bot: Bot; announce: (text: string) => void }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const now = useNow(60_000);
  const work = selectWork(state, bot.id);
  const [root, focusNext] = useFocusNext<HTMLElement>();
  const { shown, button } = useMore(work.finished, FINISHED_ROWS, work.hasMore, () =>
    store.loadMoreDeck(bot.id, "work"),
  );

  // Kept here: the row itself is gone while the change is being saved.
  const [problem, setProblem] = useState<{ botId: string; text: string } | null>(null);
  async function turnOn(): Promise<void> {
    setProblem(null);
    const failure = await store.setWorkEnabled(bot.id, true);
    if (failure !== null) return setProblem({ botId: bot.id, text: failure });
    announce(`${bot.name} can work in the background now`);
  }

  if (bot.workEnabled) {
    return <DeckWorkV2 bot={bot} announce={announce} />;
  }

  const isRunning = (item: ApiWorkItem): boolean => item.state === "running";
  const running = work.active.filter(isRunning).length;
  // What moves comes before what waits or is paused.
  const active = [...work.active].sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)));

  function runRow(item: ApiWorkItem) {
    const run = state.sessions.find((session) => session.id === item.sessionId)?.run;
    // The controls act on the chat's run, so they need it to be this one.
    const controls = run?.id === item.runId && item.state !== "stopping";
    const paused = item.state === "paused";
    const needsInbox = item.state === "waiting" && item.waitingOn?.kind === "approval";
    return (
      <div className={cn("dkRow", paused && "isPaused")} key={item.runId} data-run-id={item.runId}>
        <span
          className={cn("workingDot", item.state !== "running" && "isStill")}
          aria-hidden="true"
        />
        <button
          type="button"
          className="grow dkOpen"
          onClick={() => store.selectSession(item.sessionId)}
        >
          <b>{item.sessionTitle}</b>
          <RunLine item={item} retrying={run?.retrying === true} />
        </button>
        {needsInbox ? (
          <button type="button" className="dkText wkInboxLink" onClick={jumpToInbox}>
            Handle in Inbox ↑
          </button>
        ) : controls ? (
          <>
            <button
              type="button"
              className="dkIcon"
              aria-label={`${paused ? "Resume" : "Pause"} ${item.sessionTitle}`}
              disabled={offline}
              onClick={() => {
                if (paused) store.resumeRun(item.sessionId);
                else store.pauseRun(item.sessionId);
                announce(`${paused ? "Resumed" : "Paused"} ${item.sessionTitle}`);
              }}
            >
              <Icon name={paused ? "play" : "pause"} size={17} />
            </button>
            <button
              type="button"
              className="dkIcon"
              aria-label={`Stop ${item.sessionTitle}`}
              disabled={offline}
              onClick={() => {
                store.stopRun(item.sessionId);
                announce(`Stopping ${item.sessionTitle}`);
                focusNext("heading");
              }}
            >
              <Icon name="stop" size={16} />
            </button>
          </>
        ) : null}
      </div>
    );
  }

  return (
    <DeckSectionBox
      icon="work"
      title="Work"
      className="dkWork"
      note={running > 1 ? `${running} at once` : undefined}
      sectionRef={root}
    >
      <TurnOnWork
        bot={bot}
        problem={problem?.botId === bot.id ? problem.text : null}
        onTurnOn={() => void turnOn()}
      />
      <DeckBody
        read={selectDeckRead(state, bot.id, "work")}
        botId={bot.id}
        isEmpty={work.active.length + work.finished.length === 0}
        empty={`Nothing yet. Ask ${bot.name} for something below.`}
      >
        {work.active.length > 0 ? <div className="dkRows">{active.map(runRow)}</div> : null}
        {shown.length > 0 ? (
          <div className="dkRows isPlain">
            {shown.map((item) => (
              <button
                type="button"
                className="dkRow"
                key={item.runId}
                onClick={() => store.selectSession(item.sessionId)}
              >
                <span className={cn("dkTick", item.state !== "done" && "isOff")}>
                  <Icon
                    name={item.state === "done" ? "check" : item.state === "failed" ? "x" : "stop"}
                    size={item.state === "stopped" ? 13 : 18}
                  />
                </span>
                <span className="grow">
                  <b>{item.sessionTitle}</b>
                  <small className="dkClamp">{finishedText(item)}</small>
                </span>
                {item.finishedAt ? (
                  <small className="dkWhen">{finishedLabel(item.finishedAt, serverNow(state, now))}</small>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        {button}
      </DeckBody>
    </DeckSectionBox>
  );
}
