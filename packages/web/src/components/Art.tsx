/**
 * Raster brand art: liquid-chrome category icons (40–56px and up).
 * Tiny utility glyphs stay in Icon.tsx, and animated characters live in BotActor.tsx.
 *
 * The chrome set is alpha-transparent WebP in two tones. Set 1–3 cover the app
 * sections; Set 4 adds theme, model, chat and plus for settings rows, chat
 * cards and add buttons, and Set 5 the Deck and its sections. Only use these icons from 24px up, where the liquid
 * chrome detail reads; every smaller inline glyph (chevrons, close, check,
 * send, pause/stop/play, more) stays a crisp monochrome SVG.
 */
import { useResolvedScheme } from "@/lib/appearance";
import { cn } from "@/lib/utils";

export type ChromeIconName =
  | "screen"
  | "files"
  | "commands"
  | "ai-agents"
  | "computers"
  | "routines"
  | "memory"
  | "permissions"
  | "notes"
  | "connectors"
  | "settings"
  | "usage"
  | "theme"
  | "model"
  | "chat"
  | "plus"
  | "jump"
  | "bots"
  | "deck"
  | "inbox"
  | "work"
  | "learned";

export function ChromeIcon({
  name,
  size = 44,
  className,
  tone,
}: {
  name: ChromeIconName;
  size?: number;
  className?: string;
  /** Pin a tone; omitted, the icon follows the appearance setting. */
  tone?: "light" | "dark";
}) {
  const scheme = useResolvedScheme();
  const selectedTone = tone ?? scheme;
  const image = (
    <img
      className={cn("chromeIcon", className)}
      src={`/assets/icons/chrome-${selectedTone}/${name}.webp`}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      loading="lazy"
      decoding="async"
    />
  );
  if (tone) return image;
  return (
    <picture>
      <source srcSet={`/assets/icons/chrome-${selectedTone}/${name}.webp`} />
      {image}
    </picture>
  );
}
