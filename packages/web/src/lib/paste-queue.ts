/**
 * Session-scoped queue for clipboard image extraction.
 *
 * Proving two File wrappers are the same image can require reading bytes
 * asynchronously. A paste therefore counts as pending until its extraction
 * settles. The count and queue live outside React so they survive the chat
 * composer unmounting/remounting (for example while the Deck is open): the
 * composer keeps sending blocked for that session, and rapid pastes still
 * attach in event order.
 */

type PasteQueueListener = () => void;

const pendingBySession = new Map<string, number>();
const queueBySession = new Map<string, Promise<void>>();
const listeners = new Set<PasteQueueListener>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribePasteQueue(listener: PasteQueueListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pendingClipboardPastes(sessionId: string): number {
  return pendingBySession.get(sessionId) ?? 0;
}

/** Runs `task` after earlier pastes for the same session and tracks it as pending. */
export function enqueueClipboardPaste(sessionId: string, task: () => Promise<void>): void {
  const previous = queueBySession.get(sessionId) ?? Promise.resolve();
  pendingBySession.set(sessionId, pendingClipboardPastes(sessionId) + 1);
  emit();
  const run = previous
    .catch(() => undefined)
    .then(task)
    .catch(() => undefined);
  let queued: Promise<void> = Promise.resolve();
  queued = run.finally(() => {
    const remaining = pendingClipboardPastes(sessionId) - 1;
    if (remaining > 0) pendingBySession.set(sessionId, remaining);
    else pendingBySession.delete(sessionId);
    if (queueBySession.get(sessionId) === queued) queueBySession.delete(sessionId);
    emit();
  });
  queueBySession.set(sessionId, queued);
}
