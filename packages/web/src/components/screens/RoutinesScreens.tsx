import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_ROUTINE_RUN_IN,
  type ApiRoutine,
  type ApiRoutineRunIn,
  type ApiRoutineSchedule,
} from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { sortedSessionsForBot } from "@/lib/api";
import {
  effectiveRoutineRunIn,
  isActiveBoundOriginRoutine,
  ownChatRoutineSessionIds,
  scheduledStatusLabel,
} from "@/lib/routines";
import { getActiveBot } from "@/lib/store";
import { ChromeIcon } from "../Art";
import { MascotMoment } from "../BotBits";
import { Icon } from "../Icon";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function formatRoutineDateTime(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
    return `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

function localInputFromMs(ms: number, timeZone: string): { date: string; time: string } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      time: `${hour}:${get("minute")}`,
    };
  } catch {
    const iso = new Date(ms).toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  }
}

function outcomeLabel(outcome: string): string {
  if (outcome === "finished") return "Finished";
  if (outcome === "failed") return "Failed";
  if (outcome === "skipped") return "Skipped";
  return outcome;
}

export function RoutinesScreen({
  botId,
  hideBotTabs = false,
}: {
  botId?: string;
  /** Inside one bot page the bot picker and intro stay out of the way. */
  hideBotTabs?: boolean;
}) {
  const state = useAppState();
  const store = useAppStore();
  const activeBot = state.bots.length > 0 ? getActiveBot(state) : null;
  const [selectedBotId, setSelectedBotId] = useState(
    botId ?? activeBot?.id ?? state.bots[0]?.id ?? "",
  );
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    store.loadRoutines();
  }, [store]);

  useEffect(() => {
    if (!state.bots.some((bot) => bot.id === selectedBotId)) {
      setSelectedBotId(activeBot?.id ?? state.bots[0]?.id ?? "");
    }
  }, [activeBot?.id, selectedBotId, state.bots]);

  const bot = state.bots.find((candidate) => candidate.id === selectedBotId) ?? null;
  const routines = (state.routines ?? [])
    .filter((routine) => routine.botId === selectedBotId)
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);

  async function togglePause(routine: ApiRoutine): Promise<void> {
    setBusyId(routine.id);
    if (routine.enabled) await store.pauseRoutine(routine.id);
    else await store.resumeRoutine(routine.id);
    setBusyId(null);
  }

  async function runNow(routine: ApiRoutine): Promise<void> {
    setBusyId(routine.id);
    setActionError(null);
    const error = await store.runRoutine(routine.id);
    setBusyId(null);
    setActionError(error);
  }

  async function confirmDelete(routine: ApiRoutine): Promise<void> {
    setBusyId(routine.id);
    await store.deleteRoutine(routine.id);
    setBusyId(null);
    setConfirmId(null);
  }

  return (
    <>
      {hideBotTabs ? null : (
        <p>
          Routines run a prompt on your bot’s schedule without you present, either in their own
          chat or in an existing chat.
        </p>
      )}
      {!hideBotTabs && state.bots.length > 1 ? (
        <div className="tabs routineBotTabs" role="tablist" aria-label="Routines by bot">
          {state.bots.map((candidate) => (
            <button
              type="button"
              key={candidate.id}
              role="tab"
              aria-selected={candidate.id === selectedBotId}
              className={candidate.id === selectedBotId ? "active" : ""}
              onClick={() => {
                setSelectedBotId(candidate.id);
                setConfirmId(null);
              }}
            >
              {candidate.name}
            </button>
          ))}
        </div>
      ) : null}

      {actionError ? (
        <p id="error" role="alert">
          {actionError}
        </p>
      ) : null}

      {state.routinesAvailable === false && (state.routines ?? []).length === 0 ? (
        <div className="notice" role="status">
          Routines are not available on this server yet.
        </div>
      ) : null}

      {bot ? (
        <Button
          className="pill primary wide routineNew"
          onPress={() => store.openScreen({ name: "routineEdit", botId: bot.id })}
        >
          <ChromeIcon name="plus" size={24} />
          New routine for {bot.name}
        </Button>
      ) : null}

      {bot && routines.length === 0 ? (
        <MascotMoment
          bot={bot}
          title={`No routines for ${bot.name} yet.`}
          body="Create one for a one-off reminder or a task that repeats on a schedule."
        />
      ) : null}

      <div className="routineList">
        {routines.map((routine) => {
          const missed =
            routine.schedule?.kind === "once" &&
            routine.missedAt != null &&
            routine.nextRunAt === null;
          const done =
            !missed &&
            routine.schedule?.kind === "once" &&
            routine.nextRunAt === null &&
            (routine.lastRunAt !== null || routine.enabled);
          const paused = !routine.enabled;
          const lastRunText = routine.lastRunAt
            ? formatRoutineDateTime(routine.lastRunAt, routine.timeZone)
            : "";
          const nextText = missed
            ? "Missed"
            : done
              ? "Done"
              : paused
                ? "Paused"
                : routine.nextRunAt
                  ? `Next run: ${formatRoutineDateTime(routine.nextRunAt, routine.timeZone)} (${routine.timeZone})`
                  : "No next run";
          const lastText = routine.lastOutcome
            ? routine.lastOutcome === "skipped_machine_offline"
              ? `Last result: Finished, but ${routine.lastReason ?? "a computer was offline"}${
                  lastRunText ? ` · ${lastRunText}` : ""
                }`
              : `Last result: ${outcomeLabel(routine.lastOutcome)}${
                  lastRunText ? ` · ${lastRunText}` : ""
                }${routine.lastReason ? ` — ${routine.lastReason}` : ""}`
            : routine.lastRunAt
              ? `Last run: ${lastRunText}`
              : "Not run yet";
          const confirming = confirmId === routine.id;
          const isOriginChat = effectiveRoutineRunIn(routine) === "origin-chat";
          const isActiveOrigin = isActiveBoundOriginRoutine(routine);
          const boundSession =
            isOriginChat && routine.sessionId
              ? state.sessions.find((session) => session.id === routine.sessionId)
              : undefined;
          const boundTitle = boundSession?.title ?? "archived or removed chat";
          return (
            <div className={`item routineItem${paused ? " routinePaused" : ""}`} key={routine.id}>
              <div className="routineTop">
                <div className="grow">
                  <b>{routine.name}</b>
                  <small className="routineSchedule">{routine.scheduleText}</small>
                </div>
                <span
                  className={`badge routineState${missed ? " missed" : done ? " done" : paused ? " paused" : ""}`}
                >
                  {missed ? "Missed" : done ? "Done" : paused ? "Paused" : "Active"}
                </span>
              </div>
              {isOriginChat ? (
                <small className={`routineRunIn${isActiveOrigin ? "" : " isInactive"}`}>
                  {isActiveOrigin ? <Icon name="clock" size={13} /> : null}
                  <span>
                    {isActiveOrigin
                      ? `Scheduled · runs in ${boundTitle}`
                      : `Runs in ${boundTitle}`}
                  </span>
                </small>
              ) : null}
              <small className="routineNext">{nextText}</small>
              <small className="routineLast">{lastText}</small>
              <div className="links routineActions">
                {routine.sessionId && (!isOriginChat || boundSession) ? (
                  <button
                    type="button"
                    aria-label={`Open chat for ${routine.name}`}
                    onClick={() => store.openRoutineChat(routine.botId, routine.sessionId!)}
                  >
                    Open chat
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label={`Run ${routine.name} now`}
                  disabled={busyId === routine.id}
                  onClick={() => void runNow(routine)}
                >
                  Run now
                </button>
                <button
                  type="button"
                  aria-label={`${paused ? "Resume" : "Pause"} ${routine.name}`}
                  disabled={busyId === routine.id}
                  onClick={() => void togglePause(routine)}
                >
                  {paused ? "Resume" : "Pause"}
                </button>
                <button
                  type="button"
                  aria-label={`Edit ${routine.name}`}
                  onClick={() =>
                    store.openScreen({
                      name: "routineEdit",
                      botId: routine.botId,
                      routineId: routine.id,
                    })
                  }
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="routineDelete"
                  aria-label={`Delete ${routine.name}`}
                  onClick={() => setConfirmId(routine.id)}
                >
                  Delete
                </button>
              </div>
              {confirming ? (
                <div className="routineConfirm" role="group" aria-label={`Confirm delete ${routine.name}`}>
                  <span>
                    {isOriginChat
                      ? `Delete “${routine.name}”? The chat “${boundTitle}” stays.`
                      : `Delete “${routine.name}”? Its chat stays in the Hub.`}
                  </span>
                  <div className="links">
                    <button type="button" onClick={() => setConfirmId(null)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busyId === routine.id}
                      onClick={() => void confirmDelete(routine)}
                    >
                      Delete routine
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </>
  );
}

type ScheduleKind = "once" | "daily" | "weekdays" | "monthly" | "every";

function initialForm(
  routine: ApiRoutine | undefined,
  timeZone: string,
  defaultSessionId: string,
) {
  const schedule = routine?.schedule ?? null;
  const now = Date.now();
  const fallback = localInputFromMs(now + 3_600_000, timeZone);
  const timeText = schedule && "time" in schedule ? schedule.time : "09:00";
  let onceDate = fallback.date;
  let onceTime = fallback.time;
  if (schedule?.kind === "once") {
    const local = localInputFromMs(schedule.at, routine?.timeZone ?? timeZone);
    onceDate = local.date;
    onceTime = local.time;
  }
  const everyMinutes = schedule?.kind === "every" ? schedule.minutes : 60;
  const everyHours = everyMinutes % 60 === 0;
  const runIn: ApiRoutineRunIn = routine ? effectiveRoutineRunIn(routine) : DEFAULT_ROUTINE_RUN_IN;
  return {
    name: routine?.name ?? "",
    prompt: routine?.prompt ?? "",
    timeZone: routine?.timeZone ?? timeZone,
    runIn,
    sessionId:
      runIn === "origin-chat"
        ? routine
          ? (routine.sessionId ?? "")
          : defaultSessionId
        : defaultSessionId,
    kind: (schedule?.kind ?? "daily") as ScheduleKind,
    time: timeText,
    onceDate,
    onceTime,
    days: schedule?.kind === "weekdays" ? schedule.days : [1, 2, 3, 4, 5],
    monthDay: schedule?.kind === "monthly" ? String(schedule.day) : "1",
    everyAmount: String(
      everyHours ? Math.max(1, Math.round(everyMinutes / 60)) : everyMinutes,
    ),
    everyUnit: everyHours ? ("hours" as const) : ("minutes" as const),
  };
}

export function RoutineEditScreen({
  botId,
  routineId,
}: {
  botId: string;
  routineId?: string;
}) {
  const state = useAppState();
  const store = useAppStore();
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const routine = routineId
    ? (state.routines ?? []).find((candidate) => candidate.id === routineId)
    : undefined;
  const availableChats = sortedSessionsForBot(state.sessions, botId).filter(
    (chat) => chat.archivedAt == null,
  );
  const ownRoutineChatIds = ownChatRoutineSessionIds(state.routines);
  // Prefer the chat the user has open; otherwise avoid preselecting another
  // routine's dedicated chat when a regular active chat exists.
  const openChatId = state.openSessionByBot[botId];
  const defaultChatId =
    openChatId && availableChats.some((chat) => chat.id === openChatId)
      ? openChatId
      : (availableChats.find((chat) => !ownRoutineChatIds.has(chat.id))?.id ??
          availableChats[0]?.id ??
          "");
  const [form, setForm] = useState(() => initialForm(routine, browserTimeZone(), defaultChatId));
  const hydratedRoutineId = useRef<string | undefined>(routine?.id);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (routineId && !routine) store.loadRoutines(botId);
  }, [botId, routine, routineId, store]);

  useEffect(() => {
    if (routine && hydratedRoutineId.current !== routine.id) {
      hydratedRoutineId.current = routine.id;
      setForm(initialForm(routine, browserTimeZone(), defaultChatId));
    }
  }, [defaultChatId, routine]);

  useEffect(() => {
    if (routineId || !defaultChatId) return;
    setForm((current) =>
      current.runIn === "origin-chat" && !current.sessionId
        ? { ...current, sessionId: defaultChatId }
        : current,
    );
  }, [defaultChatId, routineId]);

  if (routineId && !routine) {
    return <p>Loading routine…</p>;
  }
  if (!bot) return <p>Bot not found.</p>;

  const editingOriginChat = routine ? effectiveRoutineRunIn(routine) === "origin-chat" : false;
  const editingActiveOrigin = routine ? isActiveBoundOriginRoutine(routine) : false;
  const editingStatusLabel = routine ? scheduledStatusLabel(routine) : null;
  const currentBoundChat =
    editingOriginChat && routine?.sessionId
      ? availableChats.find((chat) => chat.id === routine.sessionId)
      : undefined;
  const selectedChatExists = availableChats.some((chat) => chat.id === form.sessionId);

  function patchForm(patch: Partial<typeof form>): void {
    setForm((current) => ({ ...current, ...patch }));
  }

  function selectRunIn(runIn: ApiRoutineRunIn): void {
    setForm((current) => ({
      ...current,
      runIn,
      sessionId:
        runIn === "origin-chat" && !current.sessionId ? defaultChatId : current.sessionId,
    }));
  }

  function toggleDay(day: number): void {
    setForm((current) => {
      const has = current.days.includes(day);
      const days = has
        ? current.days.filter((value) => value !== day)
        : [...current.days, day].sort((a, b) => a - b);
      return { ...current, days };
    });
  }

  function buildSchedule(): ApiRoutineSchedule | string {
    switch (form.kind) {
      case "once": {
        if (!form.onceDate || !form.onceTime) return "Choose a date and time.";
        return { kind: "once", at: `${form.onceDate}T${form.onceTime}` } as unknown as ApiRoutineSchedule;
      }
      case "daily": {
        if (!form.time) return "Choose a time.";
        return { kind: "daily", time: form.time };
      }
      case "weekdays": {
        if (!form.time) return "Choose a time.";
        if (form.days.length === 0) return "Choose at least one weekday.";
        return { kind: "weekdays", days: form.days, time: form.time };
      }
      case "monthly": {
        if (!form.time) return "Choose a time.";
        const day = Number(form.monthDay);
        if (!Number.isInteger(day) || day < 1 || day > 31) {
          return "Day of month must be from 1 to 31.";
        }
        return { kind: "monthly", day, time: form.time };
      }
      case "every": {
        const amount = Number(form.everyAmount);
        if (!Number.isFinite(amount) || amount <= 0) return "Enter how often to run.";
        const minutes = form.everyUnit === "hours" ? amount * 60 : amount;
        if (!Number.isInteger(minutes) || minutes < 5) {
          return "The shortest interval is 5 minutes.";
        }
        return { kind: "every", minutes };
      }
    }
  }

  async function submit(): Promise<void> {
    const name = form.name.trim();
    const prompt = form.prompt.trim();
    if (!name) {
      setError("Give the routine a name.");
      return;
    }
    if (!prompt) {
      setError("Add the prompt the bot should run.");
      return;
    }
    const schedule = buildSchedule();
    if (typeof schedule === "string") {
      setError(schedule);
      return;
    }
    if (!form.timeZone.trim()) {
      setError("Enter an IANA time zone, for example Europe/Berlin.");
      return;
    }
    if (form.runIn === "origin-chat" && (!form.sessionId || !selectedChatExists)) {
      setError(
        availableChats.length === 0
          ? "There are no active chats available. Create a chat first or switch to its own new chat."
          : "Choose an existing active chat for this task to run in.",
      );
      return;
    }
    setError("");
    setBusy(true);
    const timeZone = form.timeZone.trim();
    // Always send an explicit mode for new routines so choosing own-chat
    // overrides the server default. Editing an unchanged own-chat routine
    // omits runIn so it cannot undo a concurrent mode change elsewhere.
    const runInFields =
      form.runIn === "origin-chat"
        ? { runIn: "origin-chat" as const, sessionId: form.sessionId }
        : routineId && !editingOriginChat
          ? {}
          : { runIn: "own-chat" as const };
    const failure = routineId
      ? await store.updateRoutine(routineId, { name, prompt, schedule, timeZone, ...runInFields })
      : await store.createRoutine(botId, { name, prompt, schedule, timeZone, ...runInFields });
    setBusy(false);
    if (failure) {
      setError(failure);
      return;
    }
    store.backScreen();
  }

  return (
    <form
      className="routineForm"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p>{routineId ? `Edit ${routine?.name ?? "routine"} for ${bot.name}.` : `New routine for ${bot.name}.`} It runs without you present.</p>
      {routine && editingOriginChat && editingStatusLabel ? (
        <div className="routineStatusBanner" role="status">
          <span
            className={`badge routineScheduledBadge${editingActiveOrigin ? "" : ` routineState ${editingStatusLabel.toLowerCase()}`}`}
          >
            {editingActiveOrigin ? <Icon name="clock" size={13} /> : null}
            <span>{editingStatusLabel}</span>
          </span>
          <span className="grow">
            {currentBoundChat
              ? `Runs in ${currentBoundChat.title}`
              : "Bound chat is archived or removed — choose another chat or switch to its own chat."}
          </span>
        </div>
      ) : null}
      <label>
        Routine name
        <input
          aria-label="Routine name"
          value={form.name}
          maxLength={80}
          placeholder="Morning brief"
          onChange={(event) => patchForm({ name: event.target.value })}
        />
      </label>
      <label>
        Prompt
        <textarea
          aria-label="Routine prompt"
          value={form.prompt}
          placeholder="What should the bot do?"
          onChange={(event) => patchForm({ prompt: event.target.value })}
        />
      </label>

      <h3>Where it runs</h3>
      <div className="choices routineRunInChoices" role="group" aria-label="Where it runs">
        <button
          type="button"
          className={`pill${form.runIn === "origin-chat" ? " primary" : ""}`}
          aria-pressed={form.runIn === "origin-chat"}
          onClick={() => selectRunIn("origin-chat")}
        >
          An existing chat
        </button>
        <button
          type="button"
          className={`pill${form.runIn === "own-chat" ? " primary" : ""}`}
          aria-pressed={form.runIn === "own-chat"}
          onClick={() => selectRunIn("own-chat")}
        >
          Its own new chat
        </button>
      </div>
      <small className="routineRunInHint">
        {form.runIn === "origin-chat"
          ? "Runs in place in the selected chat and reuses that same chat on every run."
          : "Creates and reuses its own dedicated chat separate from your regular chats."}
      </small>
      {form.runIn === "origin-chat" ? (
        <>
          <label className="routineChatPicker">
            Chat
            <select
              aria-label="Chat to run in"
              value={selectedChatExists ? form.sessionId : ""}
              onChange={(event) => patchForm({ sessionId: event.target.value })}
            >
              {!selectedChatExists ? (
                <option value="">
                  {availableChats.length === 0
                    ? "No active chats available"
                    : "Select a chat…"}
                </option>
              ) : null}
              {availableChats.map((chat) => (
                <option key={chat.id} value={chat.id}>
                  {chat.title}
                </option>
              ))}
            </select>
          </label>
          {availableChats.length === 0 ? (
            <small className="routineRunInHint" role={routine ? undefined : "status"}>
              No active chats exist for {bot.name} yet. Create a chat first or choose “Its own new
              chat”.
            </small>
          ) : null}
        </>
      ) : null}

      <h3>Schedule</h3>
      <div className="choices routineKindChoices" role="group" aria-label="Schedule kind">
        {(
          [
            ["once", "Once"],
            ["daily", "Every day"],
            ["weekdays", "Chosen weekdays"],
            ["monthly", "Day of month"],
            ["every", "Every N minutes or hours"],
          ] as const
        ).map(([kind, label]) => (
          <button
            type="button"
            key={kind}
            className={`pill${form.kind === kind ? " primary" : ""}`}
            aria-pressed={form.kind === kind}
            onClick={() => patchForm({ kind })}
          >
            {label}
          </button>
        ))}
      </div>

      {form.kind === "once" ? (
        <div className="routineGrid">
          <label>
            Run date
            <input
              type="date"
              aria-label="Run date"
              value={form.onceDate}
              onChange={(event) => patchForm({ onceDate: event.target.value })}
            />
          </label>
          <label>
            Run time
            <input
              type="time"
              aria-label="Run time"
              value={form.onceTime}
              onChange={(event) => patchForm({ onceTime: event.target.value })}
            />
          </label>
        </div>
      ) : null}

      {form.kind === "daily" || form.kind === "weekdays" || form.kind === "monthly" ? (
        <div className="routineGrid">
          {form.kind === "monthly" ? (
            <label>
              Day of month
              <input
                type="number"
                min={1}
                max={31}
                aria-label="Day of month"
                value={form.monthDay}
                onChange={(event) => patchForm({ monthDay: event.target.value })}
              />
            </label>
          ) : null}
          <label>
            Run time
            <input
              type="time"
              aria-label="Run time"
              value={form.time}
              onChange={(event) => patchForm({ time: event.target.value })}
            />
          </label>
        </div>
      ) : null}

      {form.kind === "weekdays" ? (
        <div className="choices routineDays" role="group" aria-label="Weekdays">
          {WEEKDAY_SHORT.map((short, day) => {
            const selected = form.days.includes(day);
            return (
              <button
                type="button"
                key={short}
                className={`pill${selected ? " primary" : ""}`}
                aria-label={WEEKDAYS[day]}
                aria-pressed={selected}
                onClick={() => toggleDay(day)}
              >
                {short}
              </button>
            );
          })}
        </div>
      ) : null}

      {form.kind === "every" ? (
        <div className="routineGrid">
          <label>
            Repeat every
            <input
              type="number"
              min={form.everyUnit === "hours" ? 1 : 5}
              step={1}
              aria-label="Repeat every"
              value={form.everyAmount}
              onChange={(event) => patchForm({ everyAmount: event.target.value })}
            />
          </label>
          <div className="choices routineUnit" role="group" aria-label="Interval unit">
            {(
              [
                ["minutes", "Minutes"],
                ["hours", "Hours"],
              ] as const
            ).map(([unit, label]) => (
              <button
                type="button"
                key={unit}
                className={`pill${form.everyUnit === unit ? " primary" : ""}`}
                aria-pressed={form.everyUnit === unit}
                onClick={() => patchForm({ everyUnit: unit })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <label>
        Time zone
        <input
          aria-label="Time zone"
          value={form.timeZone}
          onChange={(event) => patchForm({ timeZone: event.target.value })}
        />
      </label>
      <small className="routineTzHint">
        Defaults to this browser’s time zone ({browserTimeZone()}). Schedules use this IANA time
        zone.
      </small>

      {error ? (
        <p id="error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="routineEditActions">
        <Button type="submit" className="pill primary" isDisabled={busy}>
          {routineId ? "Save routine" : "Create routine"}
        </Button>
        <Button className="pill" onPress={() => store.backScreen()} isDisabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
