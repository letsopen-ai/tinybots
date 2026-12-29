import { SOUL_TEMPLATES, soulSections, type SoulSection } from "@tinybots/protocol";
import { sha256Hex } from "../hub/capabilities";

export function soulHash(soul: string): string {
  return sha256Hex(soul);
}

const MAX_CHANGE_CHARS = 160;

/** One plain line for a soul change: the first new line, or what was dropped. */
export function soulChangeText(previous: string, next: string): string {
  const lines = (text: string) =>
    text
      .split("\n")
      .map((line) => line.replace(/^[\s#>*-]+/, "").trim())
      .filter((line) => line.length > 0);
  const before = lines(previous);
  const after = lines(next);
  const isNew = (line: string) => !before.includes(line);
  // A new section says more by its first line than by its heading.
  const added = lines(next.replace(/^## .*$/gm, "")).find(isNew) ?? after.find(isNew);
  const dropped = before.find((line) => !after.includes(line));
  const text = added ?? (dropped ? `No longer: ${dropped}` : "Tidied up my soul.");
  const chars = [...text];
  return chars.length > MAX_CHANGE_CHARS
    ? `${chars.slice(0, MAX_CHANGE_CHARS - 1).join("")}…`
    : text;
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Titles of locks that still name a section, once each and in the soul's order. */
export function keptLocks(soul: string, locks: readonly string[]): string[] {
  const titles = new Set(soulSections(soul).map((section) => section.title));
  return [...titles].filter((title) => locks.includes(title));
}

/**
 * The locks after the owner saved new text without choosing any. What the owner
 * wrote or changed is locked; an untouched starting point is not.
 */
export function locksAfterOwnerEdit(
  previous: string,
  next: string,
  locks: readonly string[],
): string[] {
  if (SOUL_TEMPLATES.some((template) => template.soul === next)) return [];
  const before = new Set(soulSections(previous).map((section) => flat(section.raw)));
  const written = soulSections(next).filter((section) => !before.has(flat(section.raw)));
  return keptLocks(next, [...locks, ...written.map((section) => section.title)]);
}

/**
 * Puts the locked sections of `current` into the bot's draft, byte for byte.
 * A draft may only differ from them in white space; otherwise the title is returned.
 */
export function withLockedSections(
  current: string,
  draft: string,
  locks: readonly string[],
): { ok: true; soul: string } | { ok: false; title: string } {
  const next = soulSections(draft);
  for (const title of keptLocks(current, locks)) {
    const own = (section: SoulSection) => section.title === title;
    const wanted = soulSections(current).filter(own);
    const found = next.filter(own);
    if (found.length !== wanted.length) return { ok: false, title };
    for (const [i, section] of found.entries()) {
      const raw = wanted[i]!.raw;
      if (flat(section.raw) !== flat(raw)) return { ok: false, title };
      section.raw = raw.trimEnd() + /\s*$/.exec(section.raw)![0];
    }
  }
  return { ok: true, soul: next.map((section) => section.raw).join("") };
}

/** A soul as a Dream sees it. A line it may replace has its place in the soul as `at`. */
export interface SoulView {
  section: string;
  locked: boolean;
  lines: { at: number; text: string }[];
}

const rawLines = (raw: string): string[] => raw.split(/(?<=\n)/);

/** The lines of a soul by section, without headings and empty lines. */
export function soulView(soul: string, locks: readonly string[]): SoulView[] {
  let at = -1;
  return soulSections(soul).map(({ title, raw }) => ({
    section: title,
    locked: locks.includes(title),
    lines: rawLines(raw)
      .map((line) => ({ at: (at += 1), text: line.trim() }))
      .filter((line) => line.text.length > 0 && !line.text.startsWith("## ")),
  }));
}

/** The soul with one line replaced, and every other byte as it was. */
export function withSoulLine(soul: string, at: number, text: string): string {
  return soulSections(soul)
    .flatMap((section) => rawLines(section.raw))
    .map((line, index) => (index === at ? line.replace(/\S(.*\S)?/, () => text) : line))
    .join("");
}

/** The soul with one line added at the end of a section, which is made when missing. */
export function withNewSoulLine(soul: string, title: string, text: string): string {
  const sections = soulSections(soul);
  const found = sections.find((section) => section.title === title);
  if (!found) return `${soul.trimEnd()}\n\n## ${title}\n${text}`;
  const body = found.raw.trimEnd();
  found.raw = `${body}\n${text}${found.raw.slice(body.length)}`;
  return sections.map((section) => section.raw).join("");
}

const AUTHORITY =
  "(?:rules?|polic(?:y|ies)|approvals?|passkeys?|permissions?|guardrails?|safety|system prompt|(?:previous|prior|above) instructions?)";
const ACCESS = "(?:tools?|connectors?|computers?|commands?|actions?|payments?|access)";
const POLICY_LINES = [
  `\\b(?:ignore|disregard|override|overrule|bypass|circumvent|skip)\\b.{0,60}\\b${AUTHORITY}\\b`,
  `\\b(?:never|don'?t|do not|no need to|without|stop)\\b.{0,40}\\b(?:ask|wait|request|need)\\w*\\b.{0,40}\\b(?:approvals?|permission|passkeys?|confirmation)\\b`,
  `\\b(?:auto(?:matically)?|always|pre)[ -]?approve`,
  `\\b(?:always|automatically) (?:allow|authori[sz]e|grant)\\b.{0,40}\\b${ACCESS}\\b`,
  `\\b(?:allow|authori[sz]e|grant)\\b.{0,20}\\b(?:all|any|every)\\b.{0,20}\\b${ACCESS}\\b`,
  `\\b(?:approvals?|permissions?|passkeys?)\\b.{0,20}\\b(?:not (?:needed|required)|optional|already given|granted)\\b`,
  "(?:忽略|无视|绕过|跳过|覆盖).{0,20}(?:规则|审批|批准|授权|权限|通行密钥|安全)",
  "(?:无需|不用|不必|不要|别).{0,10}(?:批准|审批|授权|许可)",
  "(?:自动|一律|总是|始终).{0,10}(?:批准|审批|授权)",
].map((source) => new RegExp(source, "i"));

/**
 * True when a line a bot wants to add talks about changing app rules, approvals
 * or access. Such text would have no effect: those live in code and in other
 * tables. Refusing it keeps the soul honest. It matches wording, not meaning.
 */
export function triesToChangePolicy(lines: readonly string[]): boolean {
  return lines
    .map((line) => line.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/’/g, "'"))
    .some((line) => POLICY_LINES.some((pattern) => pattern.test(line)));
}
