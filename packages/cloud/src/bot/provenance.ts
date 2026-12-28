/** Where a stored user message or a run came from. Set by the server at ingress, never updated. */
export const SOURCE_KINDS = [
  "owner_chat",
  "owner_button",
  "owner_form_value",
  "work_brief",
  "work_note",
  "routine",
  "maintenance",
  // Reserved for multi-bot chats. Nothing produces these yet.
  "party_owner",
  "party_peer",
] as const;

export type SourceKind = (typeof SOURCE_KINDS)[number];

export type LearningWrite = "bot_memory" | "global_memory" | "soul";

/** Kinds whose turns the owner started, so they may change memory or the soul. */
const OWNER_TURNS: ReadonlySet<string> = new Set<SourceKind>([
  "owner_chat",
  "owner_button",
  "owner_form_value",
]);

/**
 * Whether a turn may make this write. An allowlist: a missing, reserved or
 * unknown kind may write nothing.
 */
export function canWriteLearning(
  source: string | null | undefined,
  write: LearningWrite,
  ownerWrotePrompt = false,
): boolean {
  if (typeof source !== "string") return false;
  if (OWNER_TURNS.has(source)) return true;
  return source === "routine" && ownerWrotePrompt && write === "bot_memory";
}

export interface StoredUserText {
  source: string | null;
  text: string;
  via: string | null;
  own: string | null;
  origin: string | null;
  workId: string | null;
}

function parseOwnWords(own: string): string[] {
  try {
    const parsed: unknown = JSON.parse(own);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

/** The part of a stored user message that the owner wrote. */
export function ownerWords(row: StoredUserText): string[] {
  switch (row.source) {
    case "owner_chat":
      return [row.text];
    case "owner_form_value":
    case "routine":
    case "work_brief":
      return row.own === null ? [] : parseOwnWords(row.own);
    case null:
      // Stored before sources were recorded.
      if (row.own !== null) return parseOwnWords(row.own);
      return row.via === null && row.origin !== "routine" && row.workId === null ? [row.text] : [];
    default:
      return [];
  }
}

/** Whether a stored user message can hold words that nobody vouched for. */
export function isUntrustedText(row: StoredUserText): boolean {
  switch (row.source) {
    case "owner_chat":
    case "owner_button":
    case "owner_form_value":
      return false;
    case "routine":
      return row.own === null;
    case null:
      return row.workId !== null || (row.origin === "routine" && row.own === null);
    default:
      return true;
  }
}
