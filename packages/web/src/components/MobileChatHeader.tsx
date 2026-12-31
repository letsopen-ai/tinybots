import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { useResolvedScheme } from "@/lib/appearance";
import { getActiveRunComputer } from "@/lib/selectors";
import { getActiveBot, getActiveSession } from "@/lib/store";
import { avatarForTheme, BOT_TILE, getBotTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { attachDrag } from "@/lib/gestures";
import { ActiveComputerBadge } from "./BotBits";
import { ChromeIcon } from "./Art";
import { Icon } from "./Icon";
import { JumpToSheet } from "./JumpToSheet";
import { MobileChatMenu } from "./MobileChatMenu";

const PULL_PX = 44;
const SWIPE_HEADER_PX = 36;
const SWIPE_THREAD_PX = 44;

export function MobileChatHeader() {
  const state = useAppState();
  const store = useAppStore();
  const scheme = useResolvedScheme();
  const bot = getActiveBot(state);
  const session = getActiveSession(state);
  const activeComputer = getActiveRunComputer(state, session);
  // Stable order keeps repeated swipes from bouncing between the two most recent chats.
  const stableSessions = state.sessions.filter(
    (candidate) => candidate.botId === bot.id && candidate.kind !== "work",
  );
  const theme = getBotTheme(bot.theme);
  const [expanded, setExpanded] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);

  const activeSessionId = session.id;
  const activeBotId = bot.id;

  // Any external change (sidebar, store, sheet selection) returns to chat.
  useEffect(() => {
    setExpanded(false);
  }, [activeSessionId, activeBotId]);

  // The composer owns the keyboard: focus collapses the header to 48px.
  useEffect(() => {
    function onFocusIn(event: FocusEvent): void {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.id === "message" || target.closest?.("#composer")) {
        setKeyboardOpen(true);
        setExpanded(false);
      }
    }
    function onFocusOut(event: FocusEvent): void {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.("#composer")) return;
      // Moving between the textarea and Send keeps the keyboard layout; only
      // focus leaving the composer entirely (or going nowhere) clears it.
      const next = event.relatedTarget as HTMLElement | null;
      if (next?.closest?.("#composer")) return;
      setKeyboardOpen(false);
    }
    function onSend(): void {
      setExpanded(false);
    }
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("tinybots:composer-send", onSend);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("tinybots:composer-send", onSend);
    };
  }, []);

  // Scrolling down into the thread collapses the header; pulling down at the
  // top of the thread expands it. Both gestures are explicit and local.
  useEffect(() => {
    const found = document.getElementById("thread");
    if (!found) return;
    const thread: HTMLElement = found;
    let pullTop = 0;
    let pulled = false;
    let swipeOk = true;

    function onScroll(): void {
      if (thread.scrollTop > 28) setExpanded(false);
    }
    function maybePull(dx: number, dy: number): void {
      if (pulled || pullTop > 2) return;
      if (dy > PULL_PX && dy > Math.abs(dx)) {
        pulled = true;
        setExpanded(true);
      }
    }
    thread.addEventListener("scroll", onScroll, { passive: true });
    const detach = attachDrag(thread, {
      accept: (target) => {
        const el = target as HTMLElement | null;
        if (el?.closest?.("button, a, input, textarea")) return false;
        // Code blocks and tables scroll sideways; leave their gestures alone.
        swipeOk = !el?.closest?.("pre, table, code");
        return true;
      },
      onStart: () => {
        pullTop = thread.scrollTop;
        pulled = false;
      },
      // Pull-down is evaluated while moving: on touch the browser may take over
      // the pan and cancel the gesture before it ever ends.
      onMove: maybePull,
      onEnd: (dx, dy) => {
        maybePull(dx, dy);
        if (pulled || !swipeOk) return;
        if (Math.abs(dx) >= SWIPE_THREAD_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
          cycleRef.current(dx < 0 ? 1 : -1);
        }
      },
    });
    return () => {
      thread.removeEventListener("scroll", onScroll);
      detach();
    };
  }, []);

  function collapse(): void {
    setExpanded(false);
  }

  // Latest session list/active id for gesture handlers registered once.
  const cycleRef = useRef<(direction: 1 | -1) => void>(() => undefined);
  cycleRef.current = (direction) => {
    if (stableSessions.length < 2) return;
    const index = stableSessions.findIndex((candidate) => candidate.id === session.id);
    const next =
      stableSessions[(index + direction + stableSessions.length) % stableSessions.length];
    if (next) store.selectSession(next.id);
  };

  // Horizontal swipe on the slim header cycles chats without expanding.
  const mainRef = useRef<HTMLButtonElement | null>(null);
  const suppressClickUntil = useRef(0);
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    return attachDrag(el, {
      onEnd: (dx, dy) => {
        if (Math.abs(dx) >= SWIPE_HEADER_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
          suppressClickUntil.current = Date.now() + 350;
          cycleRef.current(dx < 0 ? 1 : -1);
        }
      },
    });
  }, []);

  const style = {
    "--bot-accent": theme.hex,
  } as CSSProperties;

  return (
    <>
      {expanded ? (
        <button type="button" className="mh-scrim" aria-label="Close chat menu" onClick={collapse} />
      ) : null}
      <div
        className={cn("mobileChatHeader", expanded && "expanded", keyboardOpen && "isKeyboard")}
        style={style}
      >
        <div className="mh-slim">
          <button
            type="button"
            className="mh-avatar"
            style={{ background: BOT_TILE[bot.theme] }}
            aria-label={`${expanded ? "Close" : "Open"} chat menu, current ${bot.name}`}
            aria-controls="mobile-chat-menu"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <img src={avatarForTheme(bot.theme)} alt="" />
          </button>
          <button
            type="button"
            className="mh-main"
            aria-expanded={expanded}
            aria-controls="mobile-chat-menu"
            aria-label={`${expanded ? "Collapse" : "Expand"} chat header, ${bot.name}, ${session.title}`}
            ref={mainRef}
            onClick={() => {
              if (Date.now() < suppressClickUntil.current) return;
              setExpanded((value) => !value);
            }}
          >
            <span className="mh-names">
              <span className="mh-bot">{bot.name}</span>
              <span className="mh-chat">
                {session.title}
                {stableSessions.length > 1 && stableSessions.length <= 4 ? (
                  <span className="mh-dots" aria-hidden="true">
                    {stableSessions.map((candidate) => (
                      <i
                        key={candidate.id}
                        className={cn("mh-dot", candidate.id === session.id && "is-active")}
                      />
                    ))}
                  </span>
                ) : null}
              </span>
            </span>
            <span className="mh-chev" aria-hidden="true">
              <Icon name="down" size={16} />
            </span>
          </button>
          {activeComputer ? <ActiveComputerBadge computer={activeComputer} compact /> : null}
          <button
            type="button"
            className="mh-jump"
            aria-label="Jump to"
            onClick={() => {
              setExpanded(false);
              setJumpOpen(true);
            }}
          >
            <ChromeIcon
              name="jump"
              size={24}
              tone={scheme === "dark" ? "light" : "dark"}
              className="mh-jump-icon"
            />
            <span>Jump to</span>
          </button>
        </div>

        {expanded ? <MobileChatMenu onClose={collapse} /> : null}
      </div>

      <JumpToSheet isOpen={jumpOpen} onOpenChange={setJumpOpen} />
    </>
  );
}
