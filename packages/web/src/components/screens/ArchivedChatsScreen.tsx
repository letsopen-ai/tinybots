import { useEffect, useState } from "react";
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  MIN_ARCHIVE_RETENTION_DAYS,
} from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { cn } from "@/lib/utils";
import type { Session } from "@/lib/api";
import { Button } from "../ui/button";

const date = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function RetentionForm({ retentionDays }: { retentionDays: number | null }) {
  const store = useAppStore();
  const [days, setDays] = useState(String(retentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS));
  const [never, setNever] = useState(retentionDays === null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  function change(value: string | null) {
    setNever(value === null);
    if (value !== null) setDays(value);
    setError("");
    setSaved(false);
  }

  async function save() {
    const value = never ? null : Number(days);
    if (
      value !== null &&
      (!Number.isInteger(value) ||
        value < MIN_ARCHIVE_RETENTION_DAYS ||
        value > MAX_ARCHIVE_RETENTION_DAYS)
    ) {
      setError(
        `Enter a whole number from ${MIN_ARCHIVE_RETENTION_DAYS} to ${MAX_ARCHIVE_RETENTION_DAYS}.`,
      );
      return;
    }
    setBusy(true);
    const message = await store.saveArchiveRetention(value);
    setBusy(false);
    setError(message ?? "");
    setSaved(!message);
  }

  return (
    <div className="item archiveRetention">
      <b>Automatic deletion</b>
      <p>
        This setting applies to all bots on your account. Archived chats are permanently
        deleted after the number of days you choose. Select Never to keep them until you
        delete them yourself.
      </p>
      <div className="choices" role="group" aria-label="Retention presets">
        {[7, 30, DEFAULT_ARCHIVE_RETENTION_DAYS, 90, 180, 365].map((preset) => (
          <button
            key={preset}
            type="button"
            className={cn("pill", !never && days === String(preset) && "primary")}
            aria-pressed={!never && days === String(preset)}
            disabled={busy}
            onClick={() => change(String(preset))}
          >
            {preset} days
          </button>
        ))}
        <button
          type="button"
          className={cn("pill", never && "primary")}
          aria-pressed={never}
          disabled={busy}
          onClick={() => change(null)}
        >
          Never
        </button>
      </div>
      <div className="choices">
        <label htmlFor="retentionDays">Days</label>
        <input
          id="retentionDays"
          type="number"
          inputMode="numeric"
          min={MIN_ARCHIVE_RETENTION_DAYS}
          max={MAX_ARCHIVE_RETENTION_DAYS}
          value={never ? "" : days}
          disabled={busy}
          onChange={(event) => change(event.target.value)}
        />
        <Button className="pill primary" isDisabled={busy} onPress={() => void save()}>
          {busy ? "Saving…" : "Save retention"}
        </Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {saved ? <p role="status">Retention saved.</p> : null}
    </div>
  );
}

function ArchivedChat({
  session,
  botName,
  retentionDays,
}: {
  session: Session;
  botName: string;
  retentionDays: number | null | undefined;
}) {
  const store = useAppStore();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const archivedAt = session.archivedAt;
  if (archivedAt === null) return null;

  async function apply(action: "restore" | "delete") {
    setBusy(true);
    setError("");
    const ok = action === "restore"
      ? await store.restoreSession(session.id)
      : await store.deleteSession(session.id);
    if (!ok) setError(store.getState().toast ?? `Could not ${action} this chat. Try again.`);
    setBusy(false);
  }

  return (
    <section className="item archivedChat" aria-label={`${session.title} with ${botName}`}>
      <b>{session.title}</b>
      <small>{botName} · Archived {date.format(archivedAt)}</small>
      {retentionDays !== undefined ? (
        <small>
          {retentionDays === null
            ? "Kept forever"
            : `Auto-deletes ${date.format(archivedAt + retentionDays * 86_400_000)}`}
        </small>
      ) : null}
      {confirm ? (
        <>
          <p>Delete this chat and its messages permanently? This cannot be undone.</p>
          <div className="choices">
            <Button className="pill" isDisabled={busy} onPress={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button className="pill danger" isDisabled={busy} onPress={() => void apply("delete")}>
              Confirm deletion
            </Button>
          </div>
        </>
      ) : (
        <div className="choices">
          <Button className="pill" isDisabled={busy} onPress={() => void apply("restore")}>
            Restore
          </Button>
          <Button className="pill danger" isDisabled={busy} onPress={() => setConfirm(true)}>
            Delete permanently
          </Button>
        </div>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}

export function ArchivedChatsScreen() {
  const store = useAppStore();
  const { archivedSessions, archiveRetention, bots } = useAppState();
  const [listError, setListError] = useState<string | null>();
  const [settingsError, setSettingsError] = useState<string | null>();

  useEffect(() => {
    let current = true;
    void store.loadArchivedSessions().then((error) => {
      if (current) setListError(error);
    });
    void store.loadArchiveRetention().then((error) => {
      if (current) setSettingsError(error);
    });
    return () => {
      current = false;
    };
  }, [store]);

  return (
    <>
      {settingsError ? <p role="alert">{settingsError}</p> : null}
      {settingsError === null && archiveRetention ? (
        <RetentionForm retentionDays={archiveRetention.retentionDays} />
      ) : null}
      {listError === undefined || settingsError === undefined ? (
        <p role="status">Loading archived chats…</p>
      ) : listError ? (
        <p role="alert">{listError}</p>
      ) : archivedSessions.length === 0 ? (
        <p>No archived chats.</p>
      ) : (
        archivedSessions.map((session) => (
          <ArchivedChat
            key={session.id}
            session={session}
            retentionDays={settingsError ? undefined : archiveRetention?.retentionDays}
            botName={bots.find((bot) => bot.id === session.botId)?.name ?? session.botId}
          />
        ))
      )}
    </>
  );
}
