import { type CSSProperties, useEffect } from "react";
import { AppStoreContext, useAppState, useAppStore } from "@/lib/AppContext";
import { createAppStore, getActiveBot, getActiveSession, type AppStore } from "@/lib/store";
import { useAppearanceSync } from "@/lib/appearance";
import { saveLastBotId } from "@/lib/last-bot";
import { darkSurfaceAccent, getBotTheme, lightSurfaceAccent, onAccentForTheme } from "@/lib/theme";
import { Header } from "@/components/Header";
import { Icon } from "@/components/Icon";
import { MobileChatHeader } from "@/components/MobileChatHeader";
import { MOBILE_QUERY, useMediaQuery } from "@/lib/useMediaQuery";
import { Sidebar } from "@/components/Sidebar";
import { Thread } from "@/components/Thread";
import { Deck } from "@/components/deck/Deck";
import { Composer } from "@/components/Composer";
import { QueuedMessages } from "@/components/QueuedMessages";
import { ModalHost } from "@/components/ModalHost";
import { BootScreen, OnboardingScreen, SignInPage } from "@/components/LiveScreens";
import { PasskeyNotices } from "@/components/PasskeyNotices";
import { PasskeyStepScreen } from "@/components/PasskeyStepScreen";

let defaultStore: AppStore | null = null;
function getDefaultStore(): AppStore {
  if (!defaultStore) defaultStore = createAppStore();
  return defaultStore;
}

function Toast() {
  const state = useAppState();
  const store = useAppStore();
  useEffect(() => {
    if (!state.toast || !state.toastIsNote) return;
    const timer = setTimeout(() => store.setToast(null), 2800);
    return () => clearTimeout(timer);
  }, [state.toast, state.toastIsNote, store]);
  if (!state.toast) return null;
  if (state.toastIsNote) {
    return (
      <div id="toast" role="status" className="show">
        {state.toast}
      </div>
    );
  }
  return (
    // Works above an open dialog too: a click here is not a click outside it.
    <div id="toast" role="alert" className="show stays" data-react-aria-top-layer="true">
      <span>{state.toast}</span>
      <button type="button" aria-label="Close message" onClick={() => store.setToast(null)}>
        <Icon name="x" size={16} />
      </button>
    </div>
  );
}

function UsageNotices() {
  const state = useAppState();
  const store = useAppStore();
  const notices = state.usageNotices ?? [];
  if (notices.length === 0) return null;
  return (
    <div className="usageNotices" aria-label="Usage notices">
      {notices.map((notice) => (
        <div className="usageNotice" role="status" key={notice.id}>
          <span>
            <b>Usage notice</b> Today reached {notice.level}% of your daily{" "}
            {notice.kind === "tokens" ? "token" : "cost"} limit. Runs stop only when the
            hard stop is on.
          </span>
          <button
            type="button"
            aria-label="Dismiss usage notice"
            onClick={() => void store.acknowledgeUsageNotices([notice.id])}
          >
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}

function CacheBanner() {
  const state = useAppState();
  const store = useAppStore();
  const view = state.cacheView;
  if (view !== "preview" && view !== "offline") return null;
  const active = state.sessions.find(
    (session) => session.id === state.openSessionByBot[state.activeBotId],
  );
  return (
    <div className="cacheBanner" role="status" aria-live="polite">
      <span>
        {view === "offline" ? "本机副本 · 离线" : "本机副本 · 更新中…"}
        {active?.messages.length ? " · 只读" : ""}
      </span>
      {view === "offline" ? (
        <button type="button" onClick={() => store.refresh()}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

function AppView() {
  const state = useAppState();
  const store = useAppStore();
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const bot = getActiveBot(state);
  const theme = getBotTheme(bot.theme);
  const style = {
    "--accent": theme.hex,
    "--accent-ink": lightSurfaceAccent(theme.id),
    "--accent-bright": darkSurfaceAccent(theme.id),
    "--tint": `color-mix(in srgb, ${theme.hex} 14%, var(--paper))`,
    "--on-accent": onAccentForTheme(theme.id),
  } as CSSProperties;

  useEffect(() => {
    document.documentElement.style.setProperty("--accent", theme.hex);
    document.documentElement.style.setProperty(
      "--tint",
      `color-mix(in srgb, ${theme.hex} 14%, var(--paper))`,
    );
  }, [theme.hex]);

  // The next sign-in page shows this bot's character.
  useEffect(() => {
    if (state.mode === "live" && state.auth === "ready" && bot.id) saveLastBotId(theme.id);
  }, [state.mode, state.auth, bot.id, theme.id]);

  // Track the visual viewport so the mobile shell shrinks with the software
  // keyboard instead of letting the composer hide behind it. iOS can also pan
  // the visual viewport upward to keep a focused field visible; follow that
  // offset so the shell stays anchored to what is actually on screen.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      const root = document.documentElement.style;
      root.setProperty("--mobile-vh", `${Math.round(viewport.height)}px`);
      root.setProperty("--mobile-vv-top", `${Math.max(0, Math.round(viewport.offsetTop))}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      document.documentElement.style.removeProperty("--mobile-vh");
      document.documentElement.style.removeProperty("--mobile-vv-top");
    };
  }, []);

  const session = getActiveSession(state);
  const sessionId = session?.id ?? "";
  const deckOpen = state.deckOpen === true;
  useEffect(() => {
    if (state.mode !== "live" || state.auth !== "ready" || !bot.id || !sessionId) return;
    // On the Deck no chat is on screen, so none counts as being read.
    if (deckOpen) return;
    let visible = document.visibilityState === "visible";
    const send = () => store.setSessionPresence(bot.id, sessionId, visible);
    send();
    const onVisibility = () => {
      visible = document.visibilityState === "visible";
      send();
    };
    const timer = window.setInterval(() => {
      if (visible) send();
    }, 30_000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      store.setSessionPresence(bot.id, sessionId, false);
    };
  }, [store, state.mode, state.auth, bot.id, sessionId, deckOpen]);

  return (
    <div className="appRoot" style={style} data-bot={bot.id} data-theme={theme.id}>
      <div className="frame">
        <Sidebar />
        <main>
          {deckOpen ? null : isMobile ? <MobileChatHeader /> : <Header />}
          <PasskeyNotices />
          <CacheBanner />
          <UsageNotices />
          {deckOpen ? (
            <Deck key={bot.id} bot={bot} />
          ) : (
            <>
              <Thread />
              <footer>
                <QueuedMessages />
                <Composer />
              </footer>
            </>
          )}
        </main>
      </div>
      <ModalHost />
    </div>
  );
}

function AppGate() {
  const state = useAppState();
  if (state.mode === "live") {
    // A server passkey requirement always supersedes a local preview.
    if (state.passkeyStep) return <PasskeyStepScreen step={state.passkeyStep} />;
    const readOnlyPreview =
      (state.cacheView === "preview" || state.cacheView === "offline") &&
      state.bots.length > 0 &&
      state.auth !== "signin" &&
      state.auth !== "ready";
    if (!readOnlyPreview) {
      if (state.auth === "loading" || state.auth === "error") return <BootScreen />;
      if (state.auth === "signin") return <SignInPage />;
    }
    if (state.bots.length === 0) {
      return (
        <>
          <PasskeyNotices />
          <OnboardingScreen />
          <ModalHost />
        </>
      );
    }
  }
  return <AppView />;
}

export function App({ store }: { store?: AppStore } = {}) {
  useAppearanceSync();
  const appStore = store ?? getDefaultStore();
  return (
    <AppStoreContext.Provider value={appStore}>
      <AppGate />
      <Toast />
    </AppStoreContext.Provider>
  );
}

export default App;
