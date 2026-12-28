import { MAX_BOT_SOUL_CHARS, soulSections } from "@tinybots/protocol";

/** One section while the owner edits it. Untouched sections keep their exact text. */
export interface SoulDraftSection {
  key: number;
  /** Text before the first heading. It has no name. */
  opening: boolean;
  title: string;
  body: string;
  /** The text as stored; null once the owner changed it. */
  raw: string | null;
  locked: boolean;
}

let lastKey = 0;

export function newSection(): SoulDraftSection {
  return { key: (lastKey += 1), opening: false, title: "", body: "", raw: null, locked: true };
}

export function soulDraft(soul: string, locks: readonly string[]): SoulDraftSection[] {
  return soulSections(soul).map(({ title, raw }) => {
    const opening = !raw.startsWith("## ");
    const headEnd = raw.indexOf("\n");
    return {
      key: (lastKey += 1),
      opening,
      title,
      body: (opening ? raw : headEnd === -1 ? "" : raw.slice(headEnd + 1)).trimEnd(),
      raw,
      locked: locks.includes(title),
    };
  });
}

/** The soul as it will be saved. Joining untouched sections gives the stored text back. */
export function soulDraftText(sections: readonly SoulDraftSection[]): string {
  let text = "";
  for (const section of sections) {
    const raw =
      section.raw ??
      (section.opening ? section.body : `## ${section.title.trim()}\n${section.body.trimEnd()}`);
    if (text && !text.endsWith("\n")) text += "\n\n";
    else if (text && section.raw === null && !text.endsWith("\n\n")) text += "\n";
    text += raw;
  }
  return text;
}

export function soulDraftLocks(sections: readonly SoulDraftSection[]): string[] {
  return [
    ...new Set(
      sections
        .filter((section) => section.locked)
        .map((section) => (section.opening ? "" : section.title.trim())),
    ),
  ];
}

/** An owner's change to the text locks the section; they can unlock it again. */
export function editSection(
  sections: readonly SoulDraftSection[],
  key: number,
  change: { title?: string; body?: string },
): SoulDraftSection[] {
  const edit = (text: { title?: string; body?: string }) =>
    sections.map((section) =>
      section.key === key ? { ...section, ...text, raw: null, locked: true } : section,
    );
  const next = edit(change);
  const over = [...soulDraftText(next)].length - MAX_BOT_SOUL_CHARS;
  if (over <= 0) return next;
  // The text field simply stops at the limit, counted as the server counts.
  if (change.body === undefined) return [...sections];
  return edit({ body: [...change.body].slice(0, -over).join("") });
}

/** Why this draft cannot be saved, or null. */
export function soulDraftProblem(sections: readonly SoulDraftSection[]): string | null {
  const titles = sections.filter((section) => !section.opening).map((section) => section.title.trim());
  if (titles.some((title) => !title)) return "Name every section.";
  const twice = titles.find((title, index) => titles.indexOf(title) !== index);
  if (twice !== undefined) return `Two sections are named “${twice}”. Rename one.`;
  if ([...soulDraftText(sections)].length > MAX_BOT_SOUL_CHARS) return "The soul is too long.";
  return null;
}
