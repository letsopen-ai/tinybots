import { Fragment, useState } from "react";
import type { ApiLearnedItem } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { selectDeckRead, selectLearned, serverNow } from "@/lib/deck";
import { agoLabel } from "@/lib/when";
import { Icon } from "../Icon";
import { POLICY_NOTE } from "../SoulNotice";
import { keptText, MemoryChanges, undoNote } from "../MemoryBatch";
import { DeckBody, DeckSectionBox, useFocusNext, useMore, useNow, useOffline } from "./parts";

const ROWS = 3;

export function DeckLearned({ bot, announce }: { bot: Bot; announce: (text: string) => void }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const now = useNow(60_000);
  const learned = selectLearned(state, bot.id);
  const [root, focusNext] = useFocusNext<HTMLElement>();
  /** Forgotten or undone here. They keep their place, and memories can come back. */
  const [gone, setGone] = useState<ApiLearnedItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string; ok?: true } | null>(null);

  /** The batch whose changes are shown. */
  const [openId, setOpenId] = useState<string | null>(null);

  const here = new Set(learned.items.map((item) => item.id));
  const rows = [
    ...learned.items.map((item) => ({ item, isGone: false })),
    ...gone.filter((item) => !here.has(item.id)).map((item) => ({ item, isGone: true })),
  ].sort((a, b) => b.item.at - a.item.at || (a.item.id < b.item.id ? 1 : -1));
  const { shown, button } = useMore(rows, ROWS, learned.hasMore, () =>
    store.loadMoreDeck(bot.id, "learned"),
  );

  function markGone(item: ApiLearnedItem): void {
    setGone((list) => [...list.filter((other) => other.id !== item.id), item]);
  }

  function forget(item: ApiLearnedItem): void {
    markGone(item);
    store.deleteMemory(item.id);
    announce(`Forgotten: ${item.text}`);
    focusNext(item.id);
  }

  function bringBack(item: ApiLearnedItem): void {
    store.restoreMemory(item.id);
    announce(`Remembered again: ${item.text}`);
    focusNext(item.id);
  }

  async function undoSoul(item: ApiLearnedItem): Promise<void> {
    setBusyId(item.id);
    setProblem(null);
    const error = await store.undoSoulChange(bot.id, item.id);
    setBusyId(null);
    if (error) {
      setProblem({ id: item.id, text: error });
      return;
    }
    markGone(item);
    announce(`Undone: ${item.text}`);
    focusNext("heading");
  }

  async function undoBatch(item: ApiLearnedItem): Promise<void> {
    setBusyId(item.id);
    setProblem(null);
    const result = await store.undoMemoryBatch(bot.id, item.id);
    setBusyId(null);
    if (typeof result === "string") {
      setProblem({ id: item.id, text: result });
      return;
    }
    const kept = keptText(result);
    if (kept) setProblem({ id: item.id, text: kept, ok: true });
    setOpenId(null);
    markGone(item);
    announce([`Undone: ${item.text}.`, kept].filter(Boolean).join(" "));
    focusNext("heading");
  }

  return (
    <DeckSectionBox
      icon="learned"
      title="Learned"
      sectionRef={root}
      action={
        <button
          type="button"
          className="dkText"
          onClick={() => store.openBots("bot", bot.id, "memory")}
        >
          Manage
        </button>
      }
    >
      <DeckBody
        read={selectDeckRead(state, bot.id, "learned")}
        botId={bot.id}
        isEmpty={rows.length === 0}
        empty={`Nothing yet. ${bot.name} learns as you chat.`}
      >
        <div className="dkRows isPlain">
          {shown.map(({ item, isGone }) => {
            const body = (
              <>
                <b>
                  {isGone
                    ? item.type === "memory"
                      ? "Forgotten"
                      : "Undone"
                    : item.type === "batch"
                      ? "Memory updated"
                      : item.text}
                </b>
                <small>
                  {isGone ? (
                    <s>{item.text}</s>
                  ) : (
                    <>
                      {item.type === "soul" ? <span className="dkTag">Soul</span> : null}
                      {item.type === "soul" && item.policy ? `${POLICY_NOTE} ` : null}
                      {[
                        item.type === "batch" ? item.text : null,
                        agoLabel(item.at, serverNow(state, now)),
                        item.sessionTitle,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </>
                  )}
                </small>
                {problem?.id === item.id ? (
                  <small
                    className={problem.ok ? undefined : "dkError"}
                    role={problem.ok ? undefined : "alert"}
                  >
                    {problem.text}
                  </small>
                ) : null}
              </>
            );
            const isOpen = !isGone && openId === item.id;
            const row = (
              <div className={isGone ? "dkRow isGone" : "dkRow"} data-learned-id={item.id}>
                {!isGone && item.type === "batch" ? (
                  <button
                    type="button"
                    className="grow dkOpen"
                    aria-expanded={isOpen}
                    onClick={() => setOpenId(isOpen ? null : item.id)}
                  >
                    {body}
                  </button>
                ) : !isGone && item.sessionId ? (
                  <button
                    type="button"
                    className="grow dkOpen"
                    onClick={() => store.selectSession(item.sessionId!)}
                  >
                    {body}
                  </button>
                ) : (
                  <span className="grow">{body}</span>
                )}
                {item.type === "memory" ? (
                  isGone ? (
                    <button
                      type="button"
                      className="pill"
                      data-focus={item.id}
                      aria-label={`Undo, remember again: ${item.text}`}
                      disabled={offline}
                      onClick={() => bringBack(item)}
                    >
                      Undo
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="dkIcon"
                      data-focus={item.id}
                      aria-label={`Forget: ${item.text}`}
                      title="Forget"
                      disabled={offline}
                      onClick={() => forget(item)}
                    >
                      <Icon name="x" size={16} />
                    </button>
                  )
                ) : item.type === "batch" ? (
                  isGone ? null : (
                    <button
                      type="button"
                      className="pill"
                      aria-label={`Undo the memory change: ${item.text}`}
                      disabled={offline || busyId === item.id}
                      onClick={() => void undoBatch(item)}
                    >
                      Undo
                    </button>
                  )
                ) : !isGone && item.canUndo ? (
                  <button
                    type="button"
                    className="pill"
                    aria-label={`Undo the soul change: ${item.text}`}
                    disabled={offline || busyId === item.id}
                    onClick={() => void undoSoul(item)}
                  >
                    Undo
                  </button>
                ) : null}
              </div>
            );
            return (
              <Fragment key={item.id}>
                {row}
                {isOpen ? (
                  <>
                    <MemoryChanges botId={bot.id} batchId={item.id} />
                    <small className="memoryUndoNote">{undoNote(bot.name)}</small>
                  </>
                ) : null}
              </Fragment>
            );
          })}
        </div>
        {button}
      </DeckBody>
    </DeckSectionBox>
  );
}
