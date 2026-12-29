import { useEffect, useState } from "react";
import {
  MAX_MEMORIES_PER_SCOPE,
  MAX_MEMORY_CHARS,
  MEMORY_RANDOM_TEXT_MESSAGE,
} from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { MemoryItem } from "@/lib/api";
import { cn } from "@/lib/utils";

export type MemoryKind = "preference" | "fact" | "convention";

const KINDS: readonly MemoryKind[] = ["preference", "fact", "convention"];

/**
 * Owner-wide memories keep the legacy `ownerBotId: null` global scope. Bot
 * memories stay private to one bot; the server contract never changes.
 */
export function isGlobalMemory(memory: MemoryItem): boolean {
  return memory.scope === "global" || (memory.scope !== "bot" && memory.ownerBotId === null);
}

export function sharedMemoryCount(memories: readonly MemoryItem[]): number {
  return memories.filter((memory) => !memory.deleted && isGlobalMemory(memory)).length;
}

/** The form for a new memory: its text, its kind, and saving it. */
export function useNewMemory(target: { scope: "global" } | { scope: "bot"; botId: string }) {
  const store = useAppStore();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MemoryKind>("fact");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function add(done: string, saveAnyway = false): Promise<void> {
    if (!text.trim()) return;
    setBusy(true);
    const failure = await Promise.resolve(
      store.addMemory({ text, kind, ...target, ...(saveAnyway ? { saveAnyway } : {}) }),
    );
    setBusy(false);
    setMessage(failure ?? done);
    if (!failure) setText("");
  }

  return {
    text,
    write(next: string): void {
      setText(next);
      setMessage("");
    },
    kind,
    setKind,
    message,
    busy,
    add,
    /** The text only looks random, so the owner may save it anyway. */
    looksRandom: message === MEMORY_RANDOM_TEXT_MESSAGE,
  };
}

/** Says that nothing more fits, before the owner or a bot runs into it. */
export function MemoryFull({ count }: { count: number }) {
  if (count < MAX_MEMORIES_PER_SCOPE) return null;
  return (
    <p className="botPageStatus" role="status">
      This list is full ({MAX_MEMORIES_PER_SCOPE} memories). Delete some to save new ones.
    </p>
  );
}

/** One memory row with inline edit, delete and restore. */
export function MemoryRow({
  memory,
  scopeLabel,
}: {
  memory: MemoryItem;
  scopeLabel: string;
}) {
  const store = useAppStore();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.text);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editing) setText(memory.text);
  }, [editing, memory.text]);

  async function save(saveAnyway = false): Promise<void> {
    setBusy(true);
    const saved = await Promise.resolve(store.editMemory(memory.id, text, saveAnyway));
    setBusy(false);
    if (saved !== true) {
      setError(saved || "Keep it short and free of secrets.");
      return;
    }
    setError("");
    setEditing(false);
  }

  return (
    <li className={cn("sharedMemoryRow", memory.deleted && "deleted")}>
      <div className="sharedMemoryMeta">
        <span className="sharedMemoryKind">{memory.kind ?? "fact"}</span>
        <span className="sharedMemoryScope">{memory.deleted ? "Removed" : scopeLabel}</span>
      </div>
      {editing ? (
        <>
          <textarea
            className="sharedMemoryEdit"
            aria-label="Memory text"
            rows={2}
            maxLength={MAX_MEMORY_CHARS}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError("");
            }}
          />
          {error ? (
            <p className="sharedMemoryError" role="alert">
              {error}
            </p>
          ) : null}
          <div className="sharedMemoryActions">
            <button
              type="button"
              className="sharedMemoryAction primary"
              disabled={busy}
              onClick={() => void save()}
            >
              Save
            </button>
            {error === MEMORY_RANDOM_TEXT_MESSAGE ? (
              <button
                type="button"
                className="sharedMemoryAction"
                disabled={busy}
                onClick={() => void save(true)}
              >
                Save anyway
              </button>
            ) : null}
            <button
              type="button"
              className="sharedMemoryAction"
              onClick={() => {
                setText(memory.text);
                setError("");
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <b className="sharedMemoryText">{memory.text}</b>
          <div className="sharedMemoryActions">
            {memory.deleted ? (
              <button
                type="button"
                className="sharedMemoryAction"
                onClick={() => store.restoreMemory(memory.id)}
              >
                Restore
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="sharedMemoryAction"
                  onClick={() => setEditing(true)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="sharedMemoryAction"
                  onClick={() => store.deleteMemory(memory.id)}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        </>
      )}
    </li>
  );
}

/** Shared memory list and add form; every bot inherits these entries. */
export function SharedMemoryScreen() {
  const state = useAppState();
  const store = useAppStore();
  const draft = useNewMemory({ scope: "global" });

  useEffect(() => {
    store.loadMemories();
  }, [store]);

  const shared = state.memories
    .filter(isGlobalMemory)
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);

  if (state.memoriesAvailable === false) {
    return (
      <section className="botsPage sharedMemory" aria-label="Shared memory">
        <p className="botsEmpty">Memory is not available on this server yet.</p>
      </section>
    );
  }

  return (
    <section className="botsPage sharedMemory" aria-label="Shared memory">
      <div className="sharedMemoryForm">
        <label className="sharedMemoryField">
          <span>Memory</span>
          <textarea
            aria-label="New shared memory"
            rows={2}
            maxLength={MAX_MEMORY_CHARS}
            placeholder="One short sentence"
            value={draft.text}
            onChange={(event) => draft.write(event.target.value)}
          />
        </label>
        <div className="sharedMemoryFormRow">
          <div className="choices" role="group" aria-label="Memory kind">
            {KINDS.map((option) => (
              <button
                type="button"
                key={option}
                className={`pill${draft.kind === option ? " primary" : ""}`}
                aria-pressed={draft.kind === option}
                onClick={() => draft.setKind(option)}
              >
                {option}
              </button>
            ))}
          </div>
          <Button
            className="pill primary small"
            onPress={() => void draft.add("Shared memory saved.")}
            isDisabled={draft.busy || !draft.text.trim()}
          >
            Save memory
          </Button>
          {draft.looksRandom ? (
            <Button
              className="pill small"
              onPress={() => void draft.add("Shared memory saved.", true)}
              isDisabled={draft.busy}
            >
              Save anyway
            </Button>
          ) : null}
        </div>
        {draft.message ? (
          <p className="sharedMemoryStatus" role="status">
            {draft.message}
          </p>
        ) : null}
      </div>

      <MemoryFull count={sharedMemoryCount(state.memories)} />

      <h3 className="sharedMemoryTitle">
        Shared with all bots <small>{sharedMemoryCount(state.memories)}</small>
      </h3>
      {shared.length === 0 ? (
        <p className="botsEmpty">No shared memories yet.</p>
      ) : (
        <ul className="sharedMemoryList" aria-label="Shared memories">
          {shared.map((memory) => (
            <MemoryRow key={memory.id} memory={memory} scopeLabel="All bots" />
          ))}
        </ul>
      )}
    </section>
  );
}
