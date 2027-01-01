import { formatFullTimestamp, formatMessageTime, useLocalDay } from "@/lib/message-time";

/** A subtle, always-visible local timestamp for a message. */
export function MessageTimestamp({ at, now }: { at: number; now?: number }) {
  const day = useLocalDay();
  if (!Number.isFinite(at) || at <= 0) return null;
  const current = now ?? day;
  return (
    <time
      className="messageTime"
      dateTime={new Date(at).toISOString()}
      title={formatFullTimestamp(at)}
    >
      {formatMessageTime(at, current)}
    </time>
  );
}
