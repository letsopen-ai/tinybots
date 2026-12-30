import { useLayoutEffect, useRef } from "react";
import {
  buildBotActor,
  type BotActorId,
  type BotActorMode,
  type BotActorVariant,
} from "../../../../crates/tinybots-node/ui/bot-actor.js";
import "../../../../crates/tinybots-node/ui/bot-actor.css";
import { cn } from "@/lib/utils";

/**
 * The animated character, shared with the desktop window. For large views only:
 * small avatars stay still pictures.
 */
export function BotActor({
  botId,
  mode,
  size,
  className,
  variant,
  random,
}: {
  botId: BotActorId;
  mode: BotActorMode;
  size?: number;
  className?: string;
  variant?: BotActorVariant;
  random?: () => number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const randomRef = useRef(random);
  randomRef.current = random;
  useLayoutEffect(() => {
    ref.current?.replaceChildren(
      buildBotActor(document, {
        botId,
        mode,
        base: "/assets/bots/",
        variant,
        random: randomRef.current,
      }),
    );
  }, [botId, mode, variant]);
  return (
    <span
      ref={ref}
      className={cn("botActorHost", className)}
      style={size !== undefined ? { width: size, height: size } : undefined}
    />
  );
}
