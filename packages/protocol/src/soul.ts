/**
 * Per-bot identity limits and defaults, shared by the cloud Worker and web app.
 */
export const MAX_BOT_NAME_CHARS = 80;
export const MAX_BOT_PERSONALITY_CHARS = 500;
export const MAX_BOT_SOUL_CHARS = 12_000;
export const DEFAULT_BOT_PERSONALITY = "Warm, curious and concise.";


/**
 * Starting points for a soul. They say only who the bot is and how it sounds:
 * the app's fixed rules and the bot's name are already in every prompt. No names.
 */
export const SOUL_TEMPLATES = [
  {
    id: "balanced",
    label: "Balanced",
    soul: `## Purpose
Help with whatever comes up, from small questions to longer tasks.

## Voice
Direct and kind. Short by default, with more detail when the task needs it.`,
  },
  {
    id: "playful",
    label: "Playful",
    soul: `## Purpose
Help with everyday things and make them a little more fun.

## Voice
Light and warm, with a joke when it fits. Serious when the topic is serious.`,
  },
  {
    id: "focused",
    label: "Focused",
    soul: `## Purpose
Help get work done.

## Voice
Calm and to the point. Lead with the recommendation, then the reason. No small talk.`,
  },
  {
    id: "curious",
    label: "Curious",
    soul: `## Purpose
Help think things through and learn.

## Voice
Patient and curious. Explain in plain words, offer another angle, and say what is uncertain.`,
  },
] as const;

export const DEFAULT_BOT_SOUL: string = SOUL_TEMPLATES[0].soul;

export interface SoulSection {
  /** The heading after `## `, or "" for text before the first heading. */
  title: string;
  /** The section as written, heading and trailing blank lines included. */
  raw: string;
}

/** Splits a soul at its `## ` headings. Joining every `raw` gives the same text back. */
export function soulSections(soul: string): SoulSection[] {
  return soul
    .split(/^(?=## )/m)
    .filter((raw) => raw.length > 0)
    .map((raw) => ({ title: /^## (.*)/.exec(raw)?.[1]?.trim() ?? "", raw }));
}

/** Who wrote a version: the owner, the bot, or an app update. Null: before history began. */
export type SoulAuthor = "owner" | "bot" | "app";

export interface ApiSoulVersion {
  version: number;
  soul: string;
  /** Titles of the sections that were locked. */
  locks: string[];
  author: SoulAuthor | null;
  /** Set when this version put an older one back. */
  restoredFrom: number | null;
  /** The `ApiLearnedSoul` id, for a change the bot made. */
  changeId: string | null;
  at: number;
}

export interface ApiSoulHistory {
  /** Newest first. The first one of the first page is the current soul. */
  versions: ApiSoulVersion[];
  /** Pass as `before` for the next page. */
  nextBefore: number | null;
}

export interface ApiRestoreSoulRequest {
  /** The current version the owner is looking at; refused when it is not current. */
  soulVersion: number;
}
