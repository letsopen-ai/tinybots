import { useState } from "react";
import type { ApiWorkV2 } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { selectDeckRead, selectWorksV2, serverNow } from "@/lib/deck";
import { finishedLabel } from "@/lib/when";
import { cn } from "@/lib/utils";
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

const FINISHED_V2_ROWS = 5;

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

export function DeckWork({ bot, announce }: { bot: Bot; announce: (text: string) => void }) {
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
