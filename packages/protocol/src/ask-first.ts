/**
 * Shared types and bounds for "ask before spending, sending or deleting".
 *
 * Worker-free so the Hub, Bot DO and web app enforce identical limits and
 * never interpret bot-supplied text as instructions or layout.
 */

export const STEP_KINDS = ["pay", "send", "delete", "account"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const STEP_KIND_LABELS: Record<StepKind, string> = {
  pay: "Pay",
  send: "Send",
  delete: "Delete",
  account: "Account change",
};

/** 30 minutes from when the bot resumes after the owner allows once. */
export const STEP_GRANT_TTL_MS = 30 * 60 * 1000;

export const STEP_QUESTION_MAX_CHARS = 500;
export const STEP_TARGET_MAX_CHARS = 300;
export const STEP_MAX_FACTS = 20;
export const STEP_FACT_LABEL_MAX_CHARS = 80;
export const STEP_FACT_VALUE_MAX_CHARS = 500;

export type StepApprovalResult =
  | "used"
  | "unused"
  | "unknown"
  | "cancelled"
  | "expired"
  | "denied";

export interface StepFact {
  label: string;
  value: string;
}

/** Canonical arguments stored in `approvals.arguments_json` and signed by passkey. */
export interface StepApprovalArguments {
  kind: StepKind;
  question: string;
  facts: StepFact[];
  machineId: string;
  machineName: string;
  target: string;
  /** The app with the target button, as the computer named it. Never the bot's words. */
  app?: string;
  /** Set only by the server, when the owner's own message already ordered this step. */
  ownerWords?: StepOwnerWords;
}

export interface StepOwnerWords {
  /** The owner's whole message. */
  text: string;
  messageId: string;
  sentAt: number;
  /** The button or command this was used for, once it ran. */
  ran?: string;
}

/** Step approval fields exposed to the web app (reusing `ApiApproval`). */
export interface ApiStepApproval {
  kind: StepKind;
  question: string;
  facts: StepFact[];
  machineId: string;
  machineName: string;
  target: string;
  /** Deadline once the bot has resumed after "Allow once"; null before then. */
  grantExpiresAt: number | null;
  app?: string;
  ownerWords?: StepOwnerWords;
  /** True when auto-approved by the bot's Outlaw mode (server-set from proof_type). */
  autoApprovedByOutlawMode?: true;
  result: StepApprovalResult | null;
}

/** One "Always allow", for one bot, computer, app and kind of step. */
export interface ApiStepRule {
  machineId: string;
  app: string;
  kind: StepKind;
}

/**
 * Every website is the same app in a browser, so "in this app" would mean everywhere.
 * The same browser has many names: "Google Chrome", "google-chrome", "chrome.exe",
 * "org.mozilla.firefox", "Microsoft\u200bEdge". These are found anywhere in the name...
 */
const BROWSER_PARTS =
  /browser|chrome|chromium|firefox|safari|msedge|microsoftedge|iexplore|internetexplorer|librewolf|waterfox|vivaldi|duckduckgo|yandex|samsunginternet|epiphany|gnomeweb|konqueror|palemoon|seamonkey|falkon|floorp|thorium|sigmaos|ladybird|maxthon|coccoc|icecat|iceweasel|basilisk|mullvad|wavebox|sogouexplorer|chatgptatlas|operagx|operasoftware|webkit|naver|puffin|dooble|slimjet|浏览器|瀏覽器|ブラウザ|브라우저|navegador|navigateur/u;
/** ...and these only as a word of their own, because "arc" is also in "Search". */
const BROWSER_WORDS = new Set(
  "edge edgemac brave opera arc dia zen orion comet atlas helium tor web min navigator midori whale nyxt lynx surf quark aloha ecosia iridium sidekick".split(
    " ",
  ),
);

export function isBrowserApp(app: string): boolean {
  const name = app.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, " ");
  const parts = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return BROWSER_PARTS.test(parts.join("")) || parts.some((part) => BROWSER_WORDS.has(part));
}

/** Whether the owner can say "Always allow" for this step. Never to pay or change an account. */
export function stepAllowsAlways(kind: StepKind | null | undefined, app: string | null | undefined): app is string {
  return (kind === "send" || kind === "delete") && !!app && !!app.trim() && !isBrowserApp(app);
}

export function isStepKind(value: unknown): value is StepKind {
  return typeof value === "string" && (STEP_KINDS as readonly string[]).includes(value);
}

/** Strips control characters and collapses whitespace into a single plain line. */
export function sanitizeStepLine(raw: string, maxChars: number): string {
  const cleaned = raw
    // Remove ASCII control chars, bidi overrides and zero-width formatters.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

export function stepHeadline(kind: StepKind, machineName: string): string {
  const name = machineName.trim() || "this computer";
  return `${STEP_KIND_LABELS[kind]} on ${name}`;
}

export function validateStepInput(input: {
  kind: unknown;
  question: unknown;
  facts?: unknown;
  target: unknown;
}):
  | {
      ok: true;
      kind: StepKind;
      question: string;
      facts: StepFact[];
      target: string;
    }
  | { ok: false; error: string } {
  if (!isStepKind(input.kind)) {
    return { ok: false, error: "kind must be pay, send, delete, or account." };
  }
  if (typeof input.question !== "string") {
    return { ok: false, error: "question must be a short string." };
  }
  const question = sanitizeStepLine(input.question, STEP_QUESTION_MAX_CHARS + 1);
  if (!question) {
    return { ok: false, error: "question must not be empty." };
  }
  if (question.length > STEP_QUESTION_MAX_CHARS) {
    return {
      ok: false,
      error: `question must be at most ${STEP_QUESTION_MAX_CHARS} characters.`,
    };
  }
  if (typeof input.target !== "string") {
    return { ok: false, error: "target must be the button or command name." };
  }
  const target = sanitizeStepLine(input.target, STEP_TARGET_MAX_CHARS + 1);
  if (!target) {
    return { ok: false, error: "target must not be empty." };
  }
  if (target.length > STEP_TARGET_MAX_CHARS) {
    return {
      ok: false,
      error: `target must be at most ${STEP_TARGET_MAX_CHARS} characters.`,
    };
  }
  const rawFacts = input.facts ?? [];
  if (!Array.isArray(rawFacts)) {
    return { ok: false, error: "facts must be an array of { label, value } objects." };
  }
  if (rawFacts.length > STEP_MAX_FACTS) {
    return { ok: false, error: `facts may have at most ${STEP_MAX_FACTS} entries.` };
  }
  const facts: StepFact[] = [];
  for (let i = 0; i < rawFacts.length; i += 1) {
    const entry = rawFacts[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `facts[${i}] must be an object with label and value.` };
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.label !== "string" || typeof record.value !== "string") {
      return { ok: false, error: `facts[${i}] label and value must be strings.` };
    }
    const label = sanitizeStepLine(record.label, STEP_FACT_LABEL_MAX_CHARS + 1);
    const value = sanitizeStepLine(record.value, STEP_FACT_VALUE_MAX_CHARS + 1);
    if (!label || !value) {
      return { ok: false, error: `facts[${i}] label and value must not be empty.` };
    }
    if (label.length > STEP_FACT_LABEL_MAX_CHARS) {
      return {
        ok: false,
        error: `facts[${i}].label must be at most ${STEP_FACT_LABEL_MAX_CHARS} characters.`,
      };
    }
    if (value.length > STEP_FACT_VALUE_MAX_CHARS) {
      return {
        ok: false,
        error: `facts[${i}].value must be at most ${STEP_FACT_VALUE_MAX_CHARS} characters.`,
      };
    }
    facts.push({ label, value });
  }
  return { ok: true, kind: input.kind, question, facts, target };
}

export function parseStepApprovalArguments(
  args: Record<string, unknown> | null | undefined,
): StepApprovalArguments | null {
  if (!args || !isStepKind(args.kind)) return null;
  if (typeof args.question !== "string" || typeof args.target !== "string") return null;
  if (typeof args.machineId !== "string" || typeof args.machineName !== "string") return null;
  const facts: StepFact[] = [];
  if (Array.isArray(args.facts)) {
    for (const entry of args.facts.slice(0, STEP_MAX_FACTS)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.label !== "string" || typeof record.value !== "string") continue;
      const label = sanitizeStepLine(record.label, STEP_FACT_LABEL_MAX_CHARS);
      const value = sanitizeStepLine(record.value, STEP_FACT_VALUE_MAX_CHARS);
      if (label && value) facts.push({ label, value });
    }
  }
  const app = typeof args.app === "string" ? sanitizeStepLine(args.app, STEP_TARGET_MAX_CHARS) : "";
  const words =
    args.ownerWords && typeof args.ownerWords === "object"
      ? (args.ownerWords as Partial<StepOwnerWords>)
      : null;
  return {
    ...(app ? { app } : {}),
    ...(words && typeof words.text === "string" && typeof words.sentAt === "number"
      ? {
          ownerWords: {
            text: words.text,
            messageId: String(words.messageId ?? ""),
            sentAt: words.sentAt,
            ...(typeof words.ran === "string" ? { ran: words.ran } : {}),
          },
        }
      : {}),
    kind: args.kind,
    question: sanitizeStepLine(args.question, STEP_QUESTION_MAX_CHARS),
    facts,
    machineId: args.machineId,
    machineName: sanitizeStepLine(args.machineName, STEP_TARGET_MAX_CHARS),
    target: sanitizeStepLine(args.target, STEP_TARGET_MAX_CHARS),
  };
}
