import { useEffect, useRef, useState } from "react";
import type { ApiSoulHistory, ApiSoulVersion } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { serverNow } from "@/lib/deck";
import { agoLabel } from "@/lib/when";
import { Icon } from "../Icon";
import { useNow, useOffline } from "../deck/parts";

function writer(version: ApiSoulVersion, bot: Bot): string {
  if (version.author === "owner") return "You";
  if (version.author === "bot") return bot.name;
  return version.author === "app" ? "App" : "Before history";
}

/** Every version of the soul, newest first. Restoring adds a version; it removes none. */
export function SoulHistory({ bot, startOpen }: { bot: Bot; startOpen: boolean }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const now = useNow(60_000);
  const root = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(startOpen);
  const [page, setPage] = useState<ApiSoulHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  /** Goes up with every new list, so an answer for an older one is dropped. */
  const list = useRef(0);

  async function load(before?: number): Promise<void> {
    const current = before === undefined ? (list.current += 1) : list.current;
    setFailed(false);
    const next = await store.loadSoulVersions(bot.id, before);
    if (current !== list.current) return;
    if (!next) {
      setFailed(true);
      return;
    }
    setPage((old) =>
      before === undefined || !old
        ? next
        : { versions: [...old.versions, ...next.versions], nextBefore: next.nextBefore },
    );
  }

  const loaded = page !== null;
  // Again once the list is there: before that the page is too short to scroll to it.
  useEffect(() => {
    if (startOpen) root.current?.scrollIntoView?.({ block: "start" });
  }, [startOpen, loaded]);

  useEffect(() => {
    setPage(null);
    setShown(null);
    setMessage("");
  }, [bot.id]);

  useEffect(() => {
    if (open) void load();
    return () => {
      list.current += 1;
    };
  }, [open, bot.id, bot.soulVersion]);

  async function restore(version: number): Promise<void> {
    setBusy(true);
    setMessage("");
    const error = await store.restoreSoul(bot.id, version);
    setBusy(false);
    setShown(null);
    setMessage(error ?? `Version ${version} restored.`);
  }

  return (
    <section className="soulHistory" aria-label="Soul history" ref={root}>
      <button
        type="button"
        className="soulHistoryHead"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="grow">Soul history</span>
        <Icon name="down" size={16} />
      </button>
      {message ? (
        <p className="botPageStatus" role="status">
          {message}
        </p>
      ) : null}
      {open ? (
        <>
          {page ? (
            <ol className="soulVersions">
              {page.versions.map((version) => {
                const current = version.version === bot.soulVersion;
                return (
                  <li key={version.version}>
                    <div className="soulVersion">
                      <button
                        type="button"
                        className="grow"
                        aria-expanded={shown === version.version}
                        onClick={() => setShown(shown === version.version ? null : version.version)}
                      >
                        <b>
                          Version {version.version}
                          {current ? <span className="soulCurrent">Current</span> : null}
                        </b>
                        <small>
                          {[
                            writer(version, bot),
                            version.restoredFrom === null
                              ? null
                              : `Restored version ${version.restoredFrom}`,
                            agoLabel(version.at, serverNow(state, now)),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </button>
                      {current ? null : (
                        <button
                          type="button"
                          className="soulChip"
                          aria-label={`Restore version ${version.version}`}
                          disabled={busy || offline}
                          onClick={() => void restore(version.version)}
                        >
                          Restore
                        </button>
                      )}
                    </div>
                    {shown === version.version ? (
                      <div className="soulVersionText">{version.soul}</div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          ) : failed ? null : (
            <p className="botPageStatus">Loading…</p>
          )}
          {failed ? (
            <p className="botPageStatus" role="alert">
              Could not load the history.{" "}
              <button
                type="button"
                className="soulChip"
                onClick={() => void load(page?.nextBefore ?? undefined)}
              >
                Try again
              </button>
            </p>
          ) : page?.nextBefore != null ? (
            <button
              type="button"
              className="soulChip"
              onClick={() => void load(page.nextBefore!)}
            >
              Show older
            </button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
