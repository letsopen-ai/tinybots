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
  const flushLabel = running ? "Interrupt" : count > 1 ? "Send all" : "Send now";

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
        {queued.map((item) => {
          const attachmentNames = (item.attachments ?? []).map((attachment) => attachment.name);
          const label = item.text || attachmentNames.join(", ") || "Attachment";
          return (
          <li key={item.id} className="queuedItem">
            <span className="queuedText">
              {item.text}
              {attachmentNames.length > 0 ? (
                <span className="queuedAttachments">
                  {item.text ? " · " : ""}
                  {attachmentNames.join(", ")}
                </span>
              ) : null}
            </span>
            <div className="queuedItemActions">
              <button
                type="button"
                className="queuedInterrupt"
                disabled={offline || session.sending === true}
                aria-label={
                  running
                    ? count > 1
                      ? `Interrupt and send all ${count} queued messages`
                      : `Interrupt and send: ${label}`
                    : count > 1
                      ? `Send all ${count} queued messages now`
                      : `Send now: ${label}`
                }
                title={
                  running
                    ? count > 1
                      ? `Stop the current task and send all ${count} queued messages now`
                      : "Stop the current task and send now"
                    : count > 1
                      ? `Send all ${count} queued messages now`
                      : "Send now"
                }
                onClick={() => {
                  store.interruptQueuedMessages(session.id);
                  window.dispatchEvent(new Event("tinybots:composer-send"));
                }}
              >
                <Icon name="zap" size={12} />
                <span>{flushLabel}</span>
              </button>
              <button
                type="button"
                className="queuedRemove"
                disabled={offline}
                aria-label={`Remove queued message: ${label}`}
                title="Remove"
                onClick={() => store.removeQueuedMessage(session.id, item.id)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          </li>
          );
        })}
      </ul>
    </section>
  );
}
