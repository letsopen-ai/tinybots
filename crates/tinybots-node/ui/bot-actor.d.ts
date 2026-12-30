export type BotActorId = "mint-deep" | "obsidian" | "citron" | "apricot" | "honey" | "blossom";
export type BotActorMode = "idle" | "working" | "searching" | "waiting" | "done";
export type BotActorVariant = "a" | "b";

export interface BotStateAsset {
  animWebp: string;
  animVariants: Record<BotActorVariant, string>;
  staticWebp: string;
}

export interface BotAnimation {
  soleOriginY: string;
  idle: BotStateAsset;
  working: BotStateAsset;
  searching: BotStateAsset;
  waiting: BotStateAsset;
  done: BotStateAsset;
}

export const BOT_IDS: readonly BotActorId[];
export const BOT_MODES: readonly BotActorMode[];
export const BOT_VARIANTS: readonly BotActorVariant[];
export const DEFAULT_BOT_ID: BotActorId;
export const BOT_ANIM_MANIFEST: Record<BotActorId, BotAnimation>;
export function botAnimation(botId: string): BotAnimation;
export function pickBotVariant(random?: () => number): BotActorVariant;
export function buildBotActor(
  doc: Document,
  options: {
    botId: string;
    mode?: BotActorMode;
    base?: string;
    variant?: BotActorVariant;
    random?: () => number;
  },
): HTMLSpanElement;
