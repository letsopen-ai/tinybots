// The animated bot character, shared by the desktop window and the web app
// (the web imports this file), so both draw the same states from one manifest.
//
// Each character lives under `assets/bots/<color id>/` as five normalized
// 512×512 transparent animated WebPs (idle, working, searching, waiting, done)
// plus matching static posters for reduced motion and paused states, kept
// identical here and in packages/web/public.

/** Canonical color IDs: the web theme IDs, and what the Hub sends as `bot_avatar`. */
export const BOT_IDS = ["mint-deep", "obsidian", "citron", "apricot", "honey", "blossom"];

/** Distinct animated character states supported by every color pack. */
export const BOT_MODES = ["idle", "working", "searching", "waiting", "done"];

/** Who stands in the desktop window when no bot is working. */
export const DEFAULT_BOT_ID = "mint-deep";

/** Grounded baseline shared across every normalized 512×512 character frame. */
const SOLE_ORIGIN_Y = "89.84%";

function pack(soleOriginY = SOLE_ORIGIN_Y) {
  return {
    soleOriginY,
    idle: { animWebp: "idle.webp", staticWebp: "idle-static.webp" },
    working: { animWebp: "working.webp", staticWebp: "working-static.webp" },
    searching: { animWebp: "searching.webp", staticWebp: "searching-static.webp" },
    waiting: { animWebp: "waiting.webp", staticWebp: "waiting-static.webp" },
    done: { animWebp: "done.webp", staticWebp: "done-static.webp" },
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
 * Builds one decorative character. `mode` is one of `BOT_MODES`
 * ("idle" | "working" | "searching" | "waiting" | "done"); an unknown color ID
 * falls back to `obsidian`. `base` ends with "/".
 */
export function buildBotActor(doc, { botId, mode = "idle", base = "assets/bots/" }) {
  const id = BOT_IDS.includes(botId) ? botId : "obsidian";
  const state = BOT_MODES.includes(mode) ? mode : "idle";
  const animation = botAnimation(id);
  const pose = animation[state];
  const folder = `${base}${id}/`;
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
  actor.style.setProperty("--ba-sole", animation.soleOriginY);
  actor.style.setProperty("--ba-delay", `${(-BOT_IDS.indexOf(id) * PHASE_STEP_S).toFixed(1)}s`);

  const picture = make("picture", "baAnim");
  const still = doc.createElement("source");
  still.setAttribute("media", "(prefers-reduced-motion: reduce)");
  still.setAttribute("srcset", folder + pose.staticWebp);
  picture.append(still, image(pose.animWebp, "baLayer"));

  const figure = make("span", "baLayer baFigure");
  figure.append(picture, image(pose.staticWebp, "baLayer baStill", true));
  actor.append(make("span", "baShadow baShadowSeat"), figure);
  return actor;
}
