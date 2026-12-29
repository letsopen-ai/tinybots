/**
 * Character helpers for gate screens shown before any bot has been fetched.
 * Sign-in remembers the last active bot (defaulting to Mint Deep); boot loading
 * picks one of the six color IDs uniformly at random on each fresh load.
 */
import {
  BOT_IDS,
  DEFAULT_BOT_ID,
  type BotActorId,
} from "../../../../crates/tinybots-node/ui/bot-actor.js";

const KEY = "tinybots.lastBotAvatar";

export function pickRandomBotId(random: () => number = Math.random): BotActorId {
  const value = random();
  if (!Number.isFinite(value)) return DEFAULT_BOT_ID;
  const index = Math.min(BOT_IDS.length - 1, Math.max(0, Math.floor(value * BOT_IDS.length)));
  return BOT_IDS[index] ?? DEFAULT_BOT_ID;
}

export function readLastBotId(): BotActorId {
  try {
    const stored = window.localStorage.getItem(KEY);
    return BOT_IDS.find((id) => id === stored) ?? DEFAULT_BOT_ID;
  } catch {
    return DEFAULT_BOT_ID;
  }
}

export function saveLastBotId(id: BotActorId): void {
  try {
    window.localStorage.setItem(KEY, id);
  } catch {
    // Storage can be blocked; the fallback character is shown instead.
  }
}
