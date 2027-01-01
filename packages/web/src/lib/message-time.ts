import { useSyncExternalStore } from "react";

/**
 * Natural, locale-aware times for chat messages, in the viewer's local time
 * zone. Formatters are cached per locale because a long chat renders many
 * timestamps.
 */

const DAY = 86_400_000;

const timeFormats = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const yearDateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();
const fullFormats = new Map<string, Intl.DateTimeFormat>();

function key(locale: string | undefined): string {
  return locale ?? "";
}

function cached(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const id = key(locale);
  let format = cache.get(id);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    cache.set(id, format);
  }
  return format;
}

/** Some engines put a narrow no-break space before AM and PM. */
function plain(text: string): string {
  return text.replace(/[\u00a0\u202f]/g, " ");
}

function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Whole local calendar days from `now` to `at`; rounding absorbs clock changes. */
function daysAway(at: number, now: number): number {
  return Math.round((startOfDay(at) - startOfDay(now)) / DAY);
}

function timeText(at: number, locale: string | undefined): string {
  return plain(
    cached(timeFormats, locale, { hour: "numeric", minute: "2-digit" }).format(at),
  );
}

/**
 * Message time label in local time.
 * - today: `14:30` (locale decides 12h/24h, e.g. `2:30 PM`)
 * - yesterday: `Yesterday 14:30` via Intl.RelativeTimeFormat
 * - earlier this year: `Jan 2, 14:30`
 * - another year: `Jan 2, 2026, 14:30`
 */
export function formatMessageTime(
  at: number,
  now: number,
  locale?: string,
): string {
  const days = daysAway(at, now);
  if (days === 0) return timeText(at, locale);
  if (days === -1) {
    const id = key(locale);
    let relative = relativeFormats.get(id);
    if (!relative) {
      relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
      relativeFormats.set(id, relative);
    }
    const yesterday = plain(relative.format(-1, "day"));
    const start = yesterday.charAt(0).toLocaleUpperCase(locale);
    return `${start}${yesterday.slice(1)} ${timeText(at, locale)}`;
  }
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  const format = sameYear
    ? cached(dateTimeFormats, locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : cached(yearDateTimeFormats, locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
  return plain(format.format(at));
}

/** Full local date and time for a timestamp's hover title. */
export function formatFullTimestamp(at: number, locale?: string): string {
  return plain(
    cached(fullFormats, locale, { dateStyle: "medium", timeStyle: "short" }).format(at),
  );
}

function nextMidnightDelay(from: number): number {
  const next = new Date(from);
  next.setHours(24, 0, 0, 0);
  // A small buffer keeps the tick on the new day even if the timer fires early.
  return Math.max(1000, next.getTime() - from + 250);
}

const dayListeners = new Set<() => void>();
let midnightTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleMidnight(): void {
  midnightTimer = setTimeout(() => {
    for (const listener of dayListeners) listener();
    scheduleMidnight();
  }, nextMidnightDelay(Date.now()));
}

function subscribeLocalDay(listener: () => void): () => void {
  dayListeners.add(listener);
  if (midnightTimer === null) scheduleMidnight();
  return () => {
    dayListeners.delete(listener);
    if (dayListeners.size === 0 && midnightTimer !== null) {
      clearTimeout(midnightTimer);
      midnightTimer = null;
    }
  };
}

function getLocalDaySnapshot(): number {
  return startOfDay(Date.now());
}

/**
 * The current local day, refreshed once when the clock crosses midnight so a
 * chat left open overnight turns today's times into "Yesterday …".
 */
export function useLocalDay(): number {
  return useSyncExternalStore(
    subscribeLocalDay,
    getLocalDaySnapshot,
    getLocalDaySnapshot,
  );
}
