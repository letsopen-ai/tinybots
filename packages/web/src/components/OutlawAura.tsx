import type { ReactNode } from "react";
import { OUTLAW_MODE_LABEL, OUTLAW_MODE_TEXT } from "@tinybots/protocol";
import { cn } from "@/lib/utils";

/**
 * Soft halo behind a bot while Outlaw mode is on. The character art itself is
 * already the Outlaw variant (the same plush wearing its generated cap), so
 * this only adds a restrained glow around it. Renders `children` verbatim when
 * `outlaw` is false so normal bots keep their exact existing DOM.
 */
export function OutlawAvatar({
  outlaw,
  size = "md",
  className,
  children,
}: {
  outlaw?: boolean;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
  children: ReactNode;
}) {
  if (!outlaw) return <>{children}</>;
  return (
    <span
      className={cn("outlawAura", `outlawAura--${size}`, className)}
      role="img"
      aria-label={OUTLAW_MODE_LABEL}
      title={OUTLAW_MODE_LABEL}
    >
      <span className="outlawAuraGlow" aria-hidden="true" />
      <span className="outlawAuraContent">{children}</span>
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
