import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { useAppState, useAppStore } from "@/lib/AppContext";
import {
  type AppState,
  type Bot,
  type Session,
  botHasNoComputer,
  machineConnectionStatus,
  modelLabelForBot,
  sortedSessionsForBot,
} from "@/lib/api";
import { sessionAwaitingApproval } from "@/lib/approvals";
import { useResolvedScheme } from "@/lib/appearance";
import { selectInboxCount, selectWork, selectWorksV2, workActionText } from "@/lib/deck";
import { getBotComputers } from "@/lib/store";
import { deckAccent, getBotTheme } from "@/lib/theme";
import { MOBILE_QUERY, useMediaQuery } from "@/lib/useMediaQuery";
import { ChromeIcon } from "../Art";
import type { BotActorMode } from "../../../../../crates/tinybots-node/ui/bot-actor.js";
import { BotActor } from "../BotActor";
import { ComposerBox } from "../Composer";
import { Icon } from "../Icon";
import { DeckComputers } from "./DeckComputers";
import { DeckInbox } from "./DeckInbox";
import { DeckLearned } from "./DeckLearned";
import { DeckOutputs } from "./DeckOutputs";
import { DeckScheduled } from "./DeckScheduled";
import { DeckWork } from "./DeckWork";
import { DeckSectionBox, isOffline, useMore, useOffline } from "./parts";

const CHAT_ROWS = 8;

function isSessionWorking(session: Session): boolean {
  const run = session.run ?? null;
  return run !== null && !run.retrying && !run.paused && !run.waitingOn && run.status !== "stopping";
}

function sessionAwaitingSecret(session: Session, now = Date.now()): boolean {
  return (session.secretRequests ?? []).some(
    (request) => request.status === "pending" && request.expiresAt > now,
  );
}

/** What the bot is doing, in one line. `mode` picks the matching character animation. */
export function deckStatus(
  state: AppState,
  bot: Bot,
): { text: string; working: boolean; mode: BotActorMode } {
  const count = selectInboxCount(state, bot.id);
  const offline = isOffline(state);

  if (bot.workEnabled) {
    const { active, finished, loaded } = selectWorksV2(state, bot.id);
    const running = active.filter((item) => item.state === "running" && !item.stalled);
    const needsYou = active.filter((item) => item.state === "needs_you" || item.stalled);
    const paused = active.filter((item) => item.state === "paused");
    const queued = active.filter((item) => item.state === "queued");
    const waitingCount = Math.max(count, needsYou.length);
    const text = offline
      ? state.online === false
        ? "You’re offline"
        : "Reconnecting…"
      : running.length > 1
        ? `Working on ${running.length} tasks`
        : running.length === 1
          ? `Working on ${running[0]!.title}`
          : waitingCount > 0
            ? waitingCount === 1
              ? "One thing needs you"
              : `${waitingCount} things need you`
            : paused.length > 0
              ? "Paused"
              : queued.length > 0
                ? queued.length === 1
                  ? `Queued: ${queued[0]!.title}`
                  : `${queued.length} tasks queued`
                : loaded && finished.length === 0
                  ? "Ready when you are"
                  : loaded
                    ? `${finished.length} completed · Ready`
                    : "Ready";
    const working = running.length > 0 && !offline;
    const waiting = !offline && !working && (waitingCount > 0 || active.length > 0);
    const mode: BotActorMode = working ? "working" : waiting ? "waiting" : "idle";
    return { text, working, mode };
  }

  const { active, finished, loaded } = selectWork(state, bot.id);
  const running = active.filter((item) => item.state === "running" || item.state === "stopping");
  const text = offline
    ? state.online === false
      ? "You’re offline"
      : "Reconnecting…"
    : running.length > 1
      ? `Working in ${running.length} chats`
      : running.length === 1
        ? `Working on ${running[0]!.sessionTitle}`
        : count > 0
          ? count === 1
            ? "One thing needs you"
            : `${count} things need you`
          : active.length > 0
            ? active[0]!.state === "paused"
              ? "Paused"
              : (workActionText(active[0]!) ?? "Waiting")
            : loaded && finished.length === 0
              ? "Ready when you are"
              : loaded
                ? "All caught up"
                : "Ready";
  const working = running.length > 0 && !offline;
  const waiting = !offline && !working && (count > 0 || active.length > 0);
  const mode: BotActorMode = working ? "working" : waiting ? "waiting" : "idle";
  return { text, working, mode };
}

function DeckGlancePills({ bot }: { bot: Bot }) {
  const state = useAppState();
  const modelLabel = modelLabelForBot(bot, state.cloud);
  const computers = getBotComputers(state, bot.id);
  const noComputer = botHasNoComputer(bot);
  const onlineComputers = computers.filter(
    (machine) => machineConnectionStatus(machine) === "connected",
  ).length;
  const enabledConnectors = (state.connectors ?? []).filter((connector) =>
    connector.bots.some((entry) => entry.botId === bot.id && entry.enabled),
  );
  const connectorIssues = enabledConnectors.filter((connector) => connector.status !== "ready").length;

  return (
    <div className="dkGlance" aria-label="Bot status summary">
      <span className="dkGlancePill">
        <Icon name="model" size={13} />
        <span>{modelLabel}</span>
      </span>
      {enabledConnectors.length > 0 ? (
        <span className={`dkGlancePill${connectorIssues > 0 ? " isWarn" : ""}`}>
          <Icon name="link" size={13} />
          <span>
            {enabledConnectors.length}{" "}
            {enabledConnectors.length === 1 ? "connector" : "connectors"}
            {connectorIssues > 0 ? ` · ${connectorIssues} issue` : ""}
          </span>
        </span>
      ) : null}
      {noComputer ? (
        <span className="dkGlancePill">
          <Icon name="chat" size={13} />
          <span>No computer</span>
        </span>
      ) : computers.length > 0 ? (
        <span className={`dkGlancePill${onlineComputers > 0 ? " isOk" : ""}`}>
          <Icon name="laptop" size={13} />
          <span>
            {onlineComputers > 0
              ? `${onlineComputers} ${onlineComputers === 1 ? "computer" : "computers"} online`
              : "Computers offline"}
          </span>
        </span>
      ) : null}
    </div>
  );
}

function DeckChats({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const sessions = sortedSessionsForBot(state.sessions, bot.id);
  const routineSessions = new Set(
    (state.routines ?? [])
      .map((routine) => routine.sessionId)
      .filter((id): id is string => Boolean(id)),
  );
  const { shown, button } = useMore(sessions, CHAT_ROWS);
  return (
    <DeckSectionBox
      icon="chat"
      title="Chats"
      className="dkChats"
      action={
        <button
          type="button"
          className="dkText"
          onClick={() => store.createSession(bot.id)}
        >
          + New chat
        </button>
      }
    >
      {sessions.length === 0 ? (
        <p className="dkEmpty">No chats yet. Start one below.</p>
      ) : (
        <div className="dkRows isPlain">
          {shown.map((session) => {
            const working = isSessionWorking(session);
            const awaitingApproval = sessionAwaitingApproval(session);
            const awaitingSecret = sessionAwaitingSecret(session);
            const awaiting = awaitingApproval || awaitingSecret;
            const isRoutine = routineSessions.has(session.id);
            return (
              <button
                type="button"
                className="dkRow"
                key={session.id}
                onClick={() => store.selectSession(session.id)}
              >
                <Icon name="chat" />
                <span className="grow">
                  <b>{session.title}</b>
                  {awaiting ? (
                    <small className="dkChatWait">
                      {awaitingApproval ? "Approval needed" : "Secret needed"}
                    </small>
                  ) : null}
                </span>
                {working ? (
                  <span className="dkChatWorking" title="Working">
                    <i className="workingDot" aria-hidden="true" />
                    <span className="srOnly">Working</span>
                  </span>
                ) : null}
                {isRoutine ? (
                  <span className="dkChatRoutine" role="img" aria-label="Routine chat">
                    <Icon name="clock" size={14} />
                  </span>
                ) : null}
                <Icon name="right" size={17} />
              </button>
            );
          })}
        </div>
      )}
      {button}
    </DeckSectionBox>
  );
}

function DeckComposer({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start(text: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const problem = await store.startChat(bot.id, text);
    // On success the chat has taken over and this is gone.
    setBusy(false);
    setError(problem);
  }

  return (
    <footer className="dkFooter">
      {error ? (
        <p className="dkError" role="alert">
          {error}
        </p>
      ) : null}
      <ComposerBox
        botName={bot.name}
        label={`Message ${bot.name} in a new chat`}
        placeholder={`Start a new chat with ${bot.name}…`}
        value={state.deckDrafts?.[bot.id] ?? ""}
        disabled={busy || offline}
        onChange={(text) => store.setDeckDraft(bot.id, text)}
        onSubmit={(text) => void start(text)}
      />
    </footer>
  );
}

/** One bot's home: what it needs, does, created, has planned, learned and uses. */
export function Deck({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const scheme = useResolvedScheme();
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [said, setSaid] = useState("");
  const theme = getBotTheme(bot.theme);
  const accent = deckAccent(theme.id, scheme);
  const status = deckStatus(state, bot);
  const offline = isOffline(state);

  // Coming back online reads everything again; events cover the rest.
  useEffect(() => {
    if (!offline) void store.loadDeck(bot.id);
  }, [store, bot.id, offline]);

  // The button that opened the Deck may be gone, so the keyboard starts here.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) titleRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const announce = useCallback((text: string) => setSaid(text), []);
  const settingsLabel = `${bot.name}’s settings`;
  function openSettings(): void {
    if (isMobile) {
      store.openRoot({ name: "appSettings", page: "providers", hub: true, scope: "bot" });
    } else {
      store.openBots("bot", bot.id, "identity");
    }
  }

  const style = { "--accent": accent.fill, "--on-accent": accent.on } as CSSProperties;

  return (
    <section className="dk" style={style} data-bot-theme={theme.id} aria-label={`${bot.name}’s Deck`}>
      {isMobile ? (
        <div className="dkBar">
          <button
            type="button"
            className="round"
            aria-label="Back to chat"
            onClick={() => store.closeDeck()}
          >
            <Icon name="back" size={19} />
          </button>
          <ChromeIcon name="deck" size={34} />
          <b className="grow">Deck</b>
          <button type="button" className="round" aria-label={settingsLabel} onClick={openSettings}>
            <ChromeIcon name="settings" size={28} />
          </button>
        </div>
      ) : null}
      <div className="dkScroll">
        <div className="dkStage">
          {isMobile ? null : (
            <button type="button" className="dkGear" onClick={openSettings}>
              <ChromeIcon name="settings" size={26} />
              {settingsLabel}
            </button>
          )}
          <div className="dkStageText">
            <h1 ref={titleRef} tabIndex={-1} data-long={bot.name.length > 6 ? "true" : undefined}>
              {bot.name}
            </h1>
            <p>{bot.role}</p>
            <DeckGlancePills bot={bot} />
          </div>
          <div className="dkFloor">
            {status.working ? <i className="workingDot" aria-hidden="true" /> : null}
            <span>{status.text}</span>
          </div>
          <div className="dkActor">
            <BotActor botId={theme.id} mode={status.mode} />
          </div>
        </div>
        <div className="dkGrid">
          <DeckInbox bot={bot} announce={announce} />
          <DeckWork bot={bot} announce={announce} />
          <DeckOutputs bot={bot} />
          <DeckScheduled bot={bot} announce={announce} />
          <DeckLearned bot={bot} announce={announce} />
          <DeckComputers bot={bot} />
          {isMobile ? <DeckChats bot={bot} /> : null}
        </div>
      </div>
      <DeckComposer bot={bot} />
      {/* Only says what the owner just did here; timers and progress stay quiet. */}
      <p className="srOnly" role="status">
        {said}
      </p>
    </section>
  );
}
