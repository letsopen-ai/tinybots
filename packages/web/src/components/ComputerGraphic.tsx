import type { ReactNode } from "react";
import { type ComputerArt, computerOsBadge } from "@/lib/selectors";
import { cn } from "@/lib/utils";

const OS_LABEL = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
} as const;

/**
 * A computer drawing with its screen and, when known, the OS badge in the
 * bottom-left corner of the screen. Shared by the Deck and Computers lists.
 */
export function ComputerGraphic({
  art,
  os,
  off = false,
  className,
  children,
}: {
  art: ComputerArt;
  os?: string | null;
  off?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const badge = computerOsBadge(os);
  return (
    <span className={cn("dkPc", "computerGraphic", off && "isOff", className)} data-art={art}>
      <span className="dkScreen">{children}</span>
      {badge ? (
        <img
          className="dkOsBadge"
          data-os={badge}
          src={`/assets/computers/os-${badge}.webp`}
          alt={`${OS_LABEL[badge]} computer`}
          loading="lazy"
          decoding="async"
        />
      ) : null}
      <img
        className="dkPcArt"
        src={`/assets/computers/${art}.webp`}
        alt=""
        loading="lazy"
        decoding="async"
      />
    </span>
  );
}
