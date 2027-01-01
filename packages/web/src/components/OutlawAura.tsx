import type { ReactNode } from "react";
import { OUTLAW_MODE_LABEL, OUTLAW_MODE_TEXT } from "@tinybots/protocol";
import { cn } from "@/lib/utils";

/**
 * The backward snapback worn by the avatar: the Outlaw-mode signature.
 *
 * Generated raster artwork; see `public/assets/outlaw/README.md`. Its crown is
 * off centre because the brim sticks out to the right: `styles/outlaw.css`
 * holds the crown axis that centres it on the head.
 */
export function OutlawCap() {
  return (
    <span className="outlawCap" aria-hidden="true">
      <img
        className="outlawCapImg"
        src="/assets/outlaw/cap.webp"
        srcSet="/assets/outlaw/cap.webp 1x, /assets/outlaw/cap@2x.webp 2x"
        width={256}
        height={205}
        alt=""
        draggable={false}
        decoding="async"
      />
    </span>
  );
}

/**
 * Wraps any bot avatar: while Outlaw mode is on the bot wears the backward cap
 * over a soft halo. Renders `children` verbatim when `outlaw` is false so
 * normal bots keep their exact existing DOM and accessible structure.
 *
 * `circle` fits the close-up portraits; `rounded` fits the full-body
 * BotActors, whose heads are smaller in the frame.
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
      <span className="outlawAuraContent">{children}</span>
      <OutlawCap />
    </span>
  );
}

/**
 * Plain-text "Outlaw" cue shown beside a bot's name while Outlaw mode is on,
 * so the meaning does not rely on recognising the cap. Deliberately just text.
 */
export function OutlawLabel({ className }: { className?: string }) {
  return (
    <span className={cn("outlawLabel", className)} title={OUTLAW_MODE_LABEL}>
      {OUTLAW_MODE_TEXT}
    </span>
  );
}

/**
 * Suffix for a control's own `aria-label`. An `aria-label` replaces everything
 * inside the control, including the avatar's label, so a labelled button that
 * wraps an avatar has to say it itself.
 */
export function outlawLabelSuffix(outlaw: boolean | undefined): string {
  return outlaw ? `, ${OUTLAW_MODE_LABEL}` : "";
}
