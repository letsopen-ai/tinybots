import { useLayoutEffect, useRef } from "react";
import {
  buildBotActor,
  type BotActorId,
  type BotActorMode,
  type BotActorVariant,
} from "../../../../crates/tinybots-node/ui/bot-actor.js";
import "../../../../crates/tinybots-node/ui/bot-actor.css";
import { avatarForTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

/**
 * The animated character, shared with the desktop window. For large views only:
 * small avatars stay still pictures. In Outlaw mode the character wears its
 * generated Outlaw portrait instead: a still of the same plush wearing its
 * cap, with a gentle CSS bob/sway (and no motion under reduced-motion).
 */
export function BotActor({
  botId,
  mode,
  size,
  className,
  variant,
  random,
  outlaw = false,
}: {
  botId: BotActorId;
  mode: BotActorMode;
  size?: number;
  className?: string;
  variant?: BotActorVariant;
  random?: () => number;
  outlaw?: boolean;
}) {
  if (outlaw) {
    return (
      <img
        className={cn("botActorHost", "outlawActorPortrait", className)}
        style={size !== undefined ? { width: size, height: size } : undefined}
        src={avatarForTheme(botId, true)}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
      />
    );
  }
  return (
    <AnimatedBotActor
      botId={botId}
      mode={mode}
      size={size}
      className={className}
      variant={variant}
      random={random}
    />
  );
}

function AnimatedBotActor({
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
