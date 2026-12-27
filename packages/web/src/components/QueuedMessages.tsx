import { useAppState, useAppStore } from "@/lib/AppContext";
import { getActiveSession } from "@/lib/store";
import { Icon } from "./Icon";

export function QueuedMessages() {
  const state = useAppState();
  const store = useAppStore();
  const session = getActiveSession(state);
  const queued = session.queuedMessages ?? [];
  if (queued.length === 0) return null;

  const running = (session.run ?? null) !== null;
  const offline = state.mode === "live" && state.online === false;
  const count = queued.length;

  return (
    <section
      className={`queuedTray${running ? "" : " paused"}`}
      aria-label="Queued messages"
    >
      <div className="queuedTrayHead">
        <div className="queuedTrayTitle">
          <span className="queuedPill">
            {count > 1 ? `Queued · ${count}` : "Queued"}
          </span>
          {!running ? <span className="queuedPausedLabel">Paused</span> : null}
        </div>
        {count > 1 || !running ? (
          <button
            type="button"
            className="queuedClear"
            disabled={offline}
            onClick={() => store.clearQueuedMessages(session.id)}
          >
            Clear
          </button>
        ) : null}
      </div>
      <ul className="queuedList">
        {queued.map((item) => (
          <li key={item.id} className="queuedItem">
            <span className="queuedText">{item.text}</span>
            <div className="queuedItemActions">
              <button
                type="button"
                className="queuedSendNow"
                disabled={offline || session.sending === true}
                aria-label={`Send now: ${item.text}`}
                title={running ? "Stop current task and send now" : "Send now"}
                onClick={() => {
                  store.dispatchQueuedMessage(session.id, item.id);
                  window.dispatchEvent(new Event("tinybots:composer-send"));
                }}
              >
                <Icon name="zap" size={12} />
                <span>Send now</span>
              </button>
              <button
                type="button"
                className="queuedRemove"
                disabled={offline}
                aria-label={`Remove queued message: ${item.text}`}
                title="Remove"
                onClick={() => store.removeQueuedMessage(session.id, item.id)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
