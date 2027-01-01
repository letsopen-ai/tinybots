import { useRef } from "react";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { isSessionWorking, sortedSessionsForBot } from "@/lib/api";
import { sessionAwaitingApproval } from "@/lib/approvals";
import { selectWorksV2, serverNow } from "@/lib/deck";
import { avatarForTheme } from "@/lib/theme";
import { getActiveBot, getActiveSession } from "@/lib/store";
import { ChromeIcon } from "./Art";
import { useNow } from "./deck/parts";
import { Icon } from "./Icon";
import { OutlawAvatar, OutlawLabel } from "./OutlawAura";
import { Sheet } from "./ui/sheet";

const DRAG_CLOSE_PX = 60;

export function JumpToSheet({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const state = useAppState();
  const store = useAppStore();
  const bot = getActiveBot(state);
  const session = getActiveSession(state);
  const now = serverNow(state, useNow(15_000, isOpen));
  const bots = isOpen ? [bot, ...state.bots.filter((candidate) => candidate.id !== bot.id)] : [];
  const dragStart = useRef<number | null>(null);

  function go(action: () => void): void {
    onOpenChange(false);
    action();
  }

  return (
    <Sheet isOpen={isOpen} onOpenChange={onOpenChange} className="mobileJumpModal">
      <div
        className="mh-sheet-top"
        onPointerDown={(event) => {
          dragStart.current = event.clientY;
        }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          dragStart.current = null;
          if (start !== null && event.clientY - start >= DRAG_CLOSE_PX) onOpenChange(false);
        }}
        onPointerCancel={() => {
          dragStart.current = null;
        }}
      >
        <span className="mh-sheet-grab" aria-hidden="true" />
        <div className="modalHead">
          <h2 id="modal-title">Jump to</h2>
          <button
            type="button"
            className="round"
            aria-label="Close"
            onClick={() => onOpenChange(false)}
          >
            <Icon name="x" size={19} />
          </button>
        </div>
      </div>
      <button
        type="button"
        className="mh-create"
        onClick={() => go(() => store.createSession(bot.id))}
      >
        <Icon name="plus" size={19} />
        <span className="mh-title">New chat with {bot.name}</span>
      </button>
      <div className="mh-chats">
        {bots.map((candidate) => {
          const current = candidate.id === bot.id;
          const works = selectWorksV2(state, candidate.id).all;
          const chats = sortedSessionsForBot(state.sessions, candidate.id).filter(
            (chat) => chat.id !== session.id,
          );
          return (
            <section key={candidate.id} aria-label={candidate.name}>
              <h3>
                <OutlawAvatar outlaw={candidate.outlawMode} size="xs">
                  <img src={avatarForTheme(candidate.theme, candidate.outlawMode)} alt="" />
                </OutlawAvatar>
                <span className="mh-title">{candidate.name}</span>
                {candidate.outlawMode ? <OutlawLabel /> : null}
                {current ? <small>Other chats</small> : null}
              </h3>
              {chats.length === 0 ? (
                <p>{current ? "No other chats yet" : "No chats yet"}</p>
              ) : null}
              {chats.map((chat) => (
                <button
                  type="button"
                  key={chat.id}
                  onClick={() => go(() => store.selectSession(chat.id))}
                >
                  <span className="mh-title">{chat.title}</span>
                  {sessionAwaitingApproval(chat, now) ? (
                    <span className="wkStateBadge is-needs_you">Approval needed</span>
                  ) : isSessionWorking(chat, works) ? (
                    <span className="wkStateBadge is-running">Working</span>
                  ) : null}
                </button>
              ))}
            </section>
          );
        })}
      </div>
      <nav className="mh-shortcuts" aria-label="Shortcuts">
        <button
          type="button"
          aria-label={`${bot.name}’s Deck`}
          onClick={() => go(() => store.openDeck(bot.id))}
        >
          <ChromeIcon name="deck" size={30} />
          Deck
        </button>
        <button type="button" onClick={() => go(() => store.openBots("overview"))}>
          <ChromeIcon name="bots" size={30} />
          Bots
        </button>
        <button
          type="button"
          onClick={() => go(() => store.openRoot({ name: "appSettings", page: "providers", hub: true }))}
        >
          <ChromeIcon name="settings" size={30} />
          Settings
        </button>
      </nav>
    </Sheet>
  );
}
