import { messageUsageTotalTokens, type ApiMessageUsage } from "@tinybots/protocol";

/**
 * Human-friendly figures for per-reply usage in the folded message metadata.
 * Tokens are provider-reported and may be missing; durations are measured by the
 * server. Nothing here invents precision: sub-second times read "<1s", and
 * counts only appear when they are greater than zero.
 */

/** Compact token count: 845, 1.2k, 123k, 1.2M, 1.2B. Null when none reported. */
export function formatTokenCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.round(count);
  if (whole < 1) return null;
  if (whole < 1000) return String(whole);
  const units = [
    { value: 1_000_000_000, suffix: "B" },
    { value: 1_000_000, suffix: "M" },
    { value: 1_000, suffix: "k" },
  ] as const;
  let index = units.findIndex((unit) => whole >= unit.value);
  let scaled = Math.round((whole / units[index]!.value) * 10) / 10;
  // 999,950 rounds to 1000k; show it as the next unit instead.
  if (scaled >= 1000 && index > 0) {
    index -= 1;
    scaled = Math.round((whole / units[index]!.value) * 10) / 10;
  }
  return `${scaled}${units[index]!.suffix}`;
}

/**
 * Compact elapsed time: <1s, 4s, 1m, 1m 12s, 2h, 2h 5m. Null for missing or
 * non-positive values.
 */
export function formatDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return "<1s";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/** What the folded metadata can say about one reply's usage. */
export interface MessageUsageView {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Wall-clock duration (run start to finish); the one primary time figure. */
  durationLabel: string | null;
  /**
   * Active working time, only when it reads differently from the wall clock
   * (for example a paused run or one that waited on an approval).
   */
  activeLabel: string | null;
}

function positive(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function messageUsageView(usage: ApiMessageUsage | undefined): MessageUsageView | null {
  if (!usage) return null;
  const totalTokens = messageUsageTotalTokens(usage);
  const durationMs =
    typeof usage.durationMs === "number" && Number.isFinite(usage.durationMs) && usage.durationMs > 0
      ? usage.durationMs
      : null;
  const durationLabel = formatDuration(durationMs);
  // Without reported tokens or a measurable duration there is nothing honest to show.
  if (totalTokens <= 0 && durationLabel === null) return null;
  let activeLabel: string | null = null;
  const activeMs =
    durationMs !== null &&
    typeof usage.activeMs === "number" &&
    Number.isFinite(usage.activeMs) &&
    usage.activeMs >= 0 &&
    usage.activeMs <= durationMs
      ? usage.activeMs
      : null;
  if (activeMs !== null) {
    const candidate = activeMs === 0 ? "<1s" : formatDuration(activeMs);
    if (candidate && candidate !== durationLabel) activeLabel = candidate;
  }
  return {
    totalTokens,
    inputTokens: totalTokens > 0 ? positive(usage.inputTokens) : 0,
    outputTokens: totalTokens > 0 ? positive(usage.outputTokens) : 0,
    cachedTokens: totalTokens > 0 ? positive(usage.cachedTokens) : 0,
    durationLabel,
    activeLabel,
  };
}

export function showsUsage(usage: ApiMessageUsage | undefined): boolean {
  return messageUsageView(usage) !== null;
}

/** Summary fragment: "1.2k tokens", "1 token". Null when no tokens were reported. */
export function tokenUseText(usage: ApiMessageUsage | undefined): string | null {
  const view = messageUsageView(usage);
  if (!view || view.totalTokens <= 0) return null;
  const count = formatTokenCount(view.totalTokens);
  if (!count) return null;
  return `${count} ${view.totalTokens === 1 ? "token" : "tokens"}`;
}

/** Summary fragment: the wall-clock duration, e.g. "4s" or "1m 12s". */
export function durationUseText(usage: ApiMessageUsage | undefined): string | null {
  return messageUsageView(usage)?.durationLabel ?? null;
}

/** Expanded row with the token total and the non-zero provider breakdown. */
export function tokenUseDetail(usage: ApiMessageUsage | undefined): string | null {
  const view = messageUsageView(usage);
  if (!view || view.totalTokens <= 0) return null;
  const total = formatTokenCount(view.totalTokens);
  if (!total) return null;
  const parts: string[] = [];
  if (view.inputTokens > 0) parts.push(`${formatTokenCount(view.inputTokens)} input`);
  if (view.outputTokens > 0) parts.push(`${formatTokenCount(view.outputTokens)} output`);
  if (view.cachedTokens > 0) parts.push(`${formatTokenCount(view.cachedTokens)} cached`);
  return parts.length > 0 ? `Tokens: ${total} (${parts.join(" · ")})` : `Tokens: ${total}`;
}

/** Expanded row: wall clock from run start to finish. */
export function durationUseDetail(usage: ApiMessageUsage | undefined): string | null {
  const label = messageUsageView(usage)?.durationLabel;
  return label ? `Duration: ${label}` : null;
}

/** Expanded secondary row: active working time, only when it differs from wall clock. */
export function activeUseDetail(usage: ApiMessageUsage | undefined): string | null {
  const label = messageUsageView(usage)?.activeLabel;
  return label ? `Active time: ${label}` : null;
}
