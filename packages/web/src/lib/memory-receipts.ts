import type { MemoryReceipt, Message } from "./api";

/** Where each memory receipt belongs in one loaded slice of a chat. */
export interface MemoryReceiptPlacement {
  /** Receipts shown under the visible message that anchors them, in receipt order. */
  byMessageId: Map<string, MemoryReceipt[]>;
  /** Live notices from outside a chat turn (e.g. saved in Settings). */
  trailing: MemoryReceipt[];
}

/**
 * The visible message a memory receipt belongs to.
 *
 * Receipts written by a chat run carry the owner message that started the run
 * (`afterMessageId`), and the run id as a fallback. History is paged, so the
 * anchor may simply not be loaded yet: that is not an orphan, and the caller
 * hides it until its page arrives (it is never pinned to the bottom).
 *
 * Legacy records may have neither id. Server timestamps can still place them
 * when the moment they were recorded is inside the loaded history. Anything
 * older than the loaded window or impossible to place stays hidden.
 */
export function resolveMemoryReceiptAnchor(
  receipt: MemoryReceipt,
  messages: readonly Message[],
): string | null {
  // 1. The message recorded when the change happened, when it is on screen.
  if (receipt.afterMessageId && messages.some((message) => message.id === receipt.afterMessageId)) {
    return receipt.afterMessageId;
  }
  // 2. The run that made the change: its owner message starts the turn. A
  //    continuation has no owner message, so fall back to its visible reply.
  if (receipt.runId) {
    let reply: string | null = null;
    for (const message of messages) {
      if (message.runId !== receipt.runId) continue;
      if (message.role === "user") return message.id;
      reply = message.id;
    }
    if (reply) return reply;
    // The run's messages may be gone; timestamps can still place it below.
  }
  if (receipt.standalone) return null;
  // 3. Legacy or owner-action receipts without usable ids: recover a nearby
  //    turn by server time, only when that time falls inside the loaded window.
  if (messages.length === 0) return null;
  let oldest = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    if (message.createdAt < oldest) oldest = message.createdAt;
  }
  if (receipt.createdAt < oldest) return null;
  let anchor: string | null = null;
  for (const message of messages) {
    if (message.createdAt <= receipt.createdAt) anchor = message.id;
  }
  return anchor;
}

/** Splits receipts into per-message placements and live-only trailing notices. */
export function placeMemoryReceipts(
  receipts: readonly MemoryReceipt[],
  messages: readonly Message[],
): MemoryReceiptPlacement {
  const byMessageId = new Map<string, MemoryReceipt[]>();
  const trailing: MemoryReceipt[] = [];
  for (const receipt of receipts) {
    const anchor = resolveMemoryReceiptAnchor(receipt, messages);
    if (anchor) {
      const list = byMessageId.get(anchor);
      if (list) list.push(receipt);
      else byMessageId.set(anchor, [receipt]);
    } else if (receipt.standalone || receipt.live) {
      // A live notice whose message is not on screen yet (or a Settings action)
      // may wait at the end briefly; history receipts never do.
      trailing.push(receipt);
    }
  }
  return { byMessageId, trailing };
}
