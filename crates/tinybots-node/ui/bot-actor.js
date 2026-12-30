// The animated bot character, shared by the desktop window and the web app
// (the web imports this file), so both draw the same states from one manifest.
//
// Each character lives under `assets/bots/<color id>/` as five normalized
// 512×512 transparent animated WebP pairs (Variant A `<state>.webp` and
// Variant B `<state>-v2.webp` for idle, working, searching, waiting, done)
// plus matching static posters for reduced motion and paused states, kept
// identical here and in packages/web/public.

/** Canonical color IDs: the web theme IDs, and what the Hub sends as `bot_avatar`. */
export const BOT_IDS = ["mint-deep", "obsidian", "citron", "apricot", "honey", "blossom"];

/** Distinct animated character states supported by every color pack. */
export const BOT_MODES = ["idle", "working", "searching", "waiting", "done"];

/** Animation loop variants available for every `(botId, mode)` pair. */
export const BOT_VARIANTS = ["a", "b"];

/** Who stands in the desktop window when no bot is working. */
export const DEFAULT_BOT_ID = "mint-deep";

/** Grounded baseline shared across every normalized 512×512 character frame. */
const SOLE_ORIGIN_Y = "89.84%";

function statePack(state) {
  return {
    animWebp: `${state}.webp`,
    animVariants: {
      a: `${state}.webp`,
      b: `${state}-v2.webp`,
    },
    staticWebp: `${state}-static.webp`,
  };
}

function pack(soleOriginY = SOLE_ORIGIN_Y) {
  return {
    soleOriginY,
    idle: statePack("idle"),
    working: statePack("working"),
    searching: statePack("searching"),
    waiting: statePack("waiting"),
    done: statePack("done"),
  };
}

export const BOT_ANIM_MANIFEST = {
  "mint-deep": pack(),
  obsidian: pack(),
  citron: pack(),
  apricot: pack(),
  honey: pack(),
  blossom: pack(),
};

// Staggered phase offset per color ID for any host transitions.
const PHASE_STEP_S = 1.7;

export function botAnimation(botId) {
  return BOT_ANIM_MANIFEST[BOT_IDS.includes(botId) ? botId : "obsidian"];
}

/**
 * Picks uniformly between Variant A (`"a"`) and Variant B (`"b"`).
 * Invalid or non-finite RNG values clamp cleanly to Variant A.
 */
export function pickBotVariant(random = Math.random) {
  const value = typeof random === "function" ? random() : Number.NaN;
  if (!Number.isFinite(value)) return BOT_VARIANTS[0];
  const index = Math.min(
    BOT_VARIANTS.length - 1,
    Math.max(0, Math.floor(value * BOT_VARIANTS.length)),
  );
  return BOT_VARIANTS[index] ?? BOT_VARIANTS[0];
}

/**
 * Builds one decorative character. `mode` is one of `BOT_MODES`
 * ("idle" | "working" | "searching" | "waiting" | "done"); an unknown color ID
 * falls back to `obsidian`. `base` ends with "/".
 *
 * Picks uniformly at random between Variant A (`<mode>.webp`) and Variant B
 * (`<mode>-v2.webp`) unless `variant` is explicitly passed; only the selected
 * variant is loaded, with an automatic fallback to Variant A if Variant B fails.
 */
export function buildBotActor(
  doc,
  { botId, mode = "idle", base = "assets/bots/", variant, random = Math.random },
) {
  const id = BOT_IDS.includes(botId) ? botId : "obsidian";
  const state = BOT_MODES.includes(mode) ? mode : "idle";
  const chosenVariant = BOT_VARIANTS.includes(variant) ? variant : pickBotVariant(random);
  const animation = botAnimation(id);
  const pose = animation[state];
  const folder = `${base}${id}/`;
  const animFile = pose.animVariants?.[chosenVariant] ?? pose.animWebp;
  const make = (tag, className) => {
    const el = doc.createElement(tag);
    el.className = className;
    return el;
  };
  const image = (file, className, lazy = false) => {
    const el = make("img", className);
    el.src = folder + file;
    el.alt = "";
    el.draggable = false;
    el.decoding = "async";
    if (lazy) el.loading = "lazy";
    return el;
  };

  const actor = make("span", "botActor");
  actor.setAttribute("aria-hidden", "true");
  actor.dataset.bot = id;
  actor.dataset.mode = state;
  actor.dataset.variant = chosenVariant;
  actor.style.setProperty("--ba-sole", animation.soleOriginY);
  actor.style.setProperty("--ba-delay", `${(-BOT_IDS.indexOf(id) * PHASE_STEP_S).toFixed(1)}s`);

  const picture = make("picture", "baAnim");
  const still = doc.createElement("source");
  still.setAttribute("media", "(prefers-reduced-motion: reduce)");
  still.setAttribute("srcset", folder + pose.staticWebp);
  const animImg = image(animFile, "baLayer");
  if (animFile !== pose.animWebp) {
    animImg.addEventListener(
      "error",
      () => {
        if (actor.dataset.variant === "a") return;
        actor.dataset.variant = "a";
        animImg.src = folder + pose.animWebp;
      },
      { once: true },
    );
  }
  picture.append(still, animImg);

  const figure = make("span", "baLayer baFigure");
  figure.append(picture, image(pose.staticWebp, "baLayer baStill", true));
  actor.append(make("span", "baShadow baShadowSeat"), figure);
  return actor;
}
