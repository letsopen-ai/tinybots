/**
 * Works out calendar dates from the owner's words and the day they wrote them.
 * Code does this, not the model: a date a memory gives must be one of these.
 * Words with more than one reading, such as "next Friday", give no date.
 */
const DAY_MS = 24 * 60 * 60_000;
const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
const MONTH = `(${MONTHS.map((name) => `${name}|${name.slice(0, 3)}`).join("|")}|sept)\\.?`;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAY = `(${WEEKDAYS.join("|")})`;
const COUNT = "(a|an|one|two|three|four|five|six|seven|\\d{1,3})";
const COUNTS = ["", "one", "two", "three", "four", "five", "six", "seven"];

const count = (word: string): number =>
  /\d/.test(word) ? Number(word) : word === "a" || word === "an" ? 1 : COUNTS.indexOf(word);

function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

const shift = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export function resolvedDates(quote: string, sentOn: string): Set<string> {
  const found = new Set<string>();
  const add = (date: string | null) => {
    if (date) found.add(date);
  };
  let text = quote.toLowerCase();
  /** Runs and removes each match, so "the day after tomorrow" is not also "tomorrow". */
  const take = (pattern: string, resolve: (match: string[]) => string | null) => {
    text = text.replace(new RegExp(pattern, "gu"), (...match) => {
      add(resolve(match.slice(0, -2).map(String)));
      return " ";
    });
  };
  const month = (name: string) => MONTHS.findIndex((full) => full.startsWith(name.slice(0, 3))) + 1;

  take("(?<!\\d)(\\d{4})-(\\d{2})-(\\d{2})(?!\\d)", (m) => isoDate(+m[1]!, +m[2]!, +m[3]!));
  take("(\\d{4})年(\\d{1,2})月(\\d{1,2})[日号]", (m) => isoDate(+m[1]!, +m[2]!, +m[3]!));
  take(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, (m) =>
    isoDate(+m[3]!, month(m[1]!), +m[2]!),
  );
  take(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH},? (\\d{4})\\b`, (m) =>
    isoDate(+m[3]!, month(m[2]!), +m[1]!),
  );
  take("\\bday after tomorrow\\b|(?<!大)后天", () => shift(sentOn, 2));
  take("\\bday before yesterday\\b|(?<!大)前天", () => shift(sentOn, -2));
  take("\\btomorrow\\b|明天|明晚", () => shift(sentOn, 1));
  take("\\byesterday\\b|昨天|昨晚", () => shift(sentOn, -1));
  take("\\btoday\\b|\\btonight\\b|今天|今晚", () => sentOn);
  take(`\\bin ${COUNT} (day|week)s?\\b`, (m) =>
    shift(sentOn, count(m[1]!) * (m[2] === "week" ? 7 : 1)),
  );
  take(`\\b${COUNT} (day|week)s? ago\\b`, (m) =>
    shift(sentOn, -count(m[1]!) * (m[2] === "week" ? 7 : 1)),
  );
  take("(\\d{1,3}) ?天后", (m) => shift(sentOn, +m[1]!));
  take("(\\d{1,3}) ?天前", (m) => shift(sentOn, -+m[1]!));
  // "This Friday" is clear only while Friday is still ahead in the same week.
  take(`\\bthis ${WEEKDAY}\\b`, (m) => {
    const now = (new Date(`${sentOn}T00:00:00Z`).getUTCDay() + 6) % 7;
    const then = (WEEKDAYS.indexOf(m[1]!) + 6) % 7;
    return then > now ? shift(sentOn, then - now) : null;
  });
  return found;
}

const UNCLEAR = new RegExp(
  [
    "\\b(?:today|tonight|tomorrow|yesterday)\\b",
    `\\b(?:this|next|last|past|coming) (?:week|weekend|month|year|morning|afternoon|evening|night|spring|summer|autumn|fall|winter|${WEEKDAYS.join("|")})\\b`,
    `\\b${COUNT} (?:day|week|month|year)s? ago\\b`,
    `\\bin ${COUNT} (?:day|week|month|year)s?\\b`,
    // "Every Friday" and "on Fridays" repeat. "On Friday" is one day nobody can place later.
    `(?<!\\b(?:every|each|other) )\\b${WEEKDAY}\\b`,
    "今天|今晚|明天|明晚|昨天|昨晚|后天|前天|今年|明年|去年|刚才",
    "[这上下]个?(?:周|星期|礼拜|月)",
    "\\d+ ?(?:天|周|个月|年)[前后]",
  ].join("|"),
  "iu",
);

/** Whether a memory would point at a time that only made sense when it was written. */
export function unclearDate(text: string): boolean {
  return UNCLEAR.test(text);
}
