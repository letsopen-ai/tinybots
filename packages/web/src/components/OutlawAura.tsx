import type { ReactNode } from "react";
import { OUTLAW_MODE_LABEL, OUTLAW_MODE_PILL } from "@tinybots/protocol";
import { cn } from "@/lib/utils";

export function OutlawBoltIcon({ className }: { className?: string }) {
  return (
    <svg
      className={cn("outlawBoltIcon", className)}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M9.6 1.2L3.1 9.1h4.1L6.4 14.8l6.5-7.9H8.8l.8-5.7z" />
    </svg>
  );
}

/**
 * Shared animated aura wrapper for any bot avatar when Outlaw mode is on.
 * Renders `children` verbatim when `outlaw` is false so non-Outlaw bots keep
 * their exact existing DOM and accessible structure.
 */
export function OutlawAvatar({
  outlaw,
  size = "md",
  shape = "circle",
  className,
  children,
}: {
  outlaw?: boolean;
  size?: "xs" | "sm" | "md" | "lg";
  shape?: "circle" | "rounded";
  className?: string;
  children: ReactNode;
}) {
  if (!outlaw) return <>{children}</>;
  return (
    <span
      className={cn("outlawAura", `outlawAura--${size}`, `outlawAura--${shape}`, className)}
      role="img"
      aria-label={OUTLAW_MODE_LABEL}
      title={OUTLAW_MODE_LABEL}
    >
      <span className="outlawAuraGlow" aria-hidden="true" />
      <span className="outlawAuraRing" aria-hidden="true" />
      <span className="outlawAuraSpark" aria-hidden="true">
        <OutlawBoltIcon />
      </span>
      <span className="outlawAuraContent">{children}</span>
    </span>
  );
}

/** Compact visible text cue placed beside a bot's name while Outlaw mode is on. */
export function OutlawPill({ className }: { className?: string }) {
  return (
    <span
      className={cn("outlawPill", className)}
      title={OUTLAW_MODE_LABEL}
      aria-label={OUTLAW_MODE_LABEL}
    >
      <OutlawBoltIcon />
      <span>{OUTLAW_MODE_PILL}</span>
    </span>
  );
}
