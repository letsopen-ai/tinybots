import type { ApiOutputItem } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";
import { selectOutputs, serverNow } from "@/lib/deck";
import { agoLabel } from "@/lib/when";
import { Icon } from "../Icon";
import { DeckSectionBox, useMore, useNow } from "./parts";

const OUTPUT_CARDS = 6;

function outputTitle(item: ApiOutputItem): string {
  if (item.type === "artifact") return item.title || "Untitled artifact";
  return item.caption || item.sourceLabel || "Image";
}

function outputBadge(item: ApiOutputItem): string {
  if (item.type === "artifact") return item.kind === "mermaid" ? "Diagram" : "Interactive";
  return item.source === "computer" ? "Screenshot" : "Image";
}

/** Recent artifacts and images created by this bot. Hidden completely when empty. */
export function DeckOutputs({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const now = serverNow(state, useNow(60_000));
  const { items } = selectOutputs(state, bot.id);
  const { shown, button } = useMore(items, OUTPUT_CARDS);

  if (items.length === 0) return null;

  return (
    <DeckSectionBox
      icon="files"
      title="Outputs"
      note={`${items.length} recent`}
      className="dkOutputs"
    >
      <div className="dkOutputGrid">
        {shown.map((item) => (
          <button
            type="button"
            key={`${item.type}:${item.id}`}
            className="dkOutputCard"
            data-output-id={item.id}
            onClick={() => store.selectSession(item.sessionId)}
          >
            {item.type === "image" ? (
              <span className="dkOutputThumb" aria-hidden="true">
                <img
                  src={`/api/bots/${encodeURIComponent(bot.id)}/images/${encodeURIComponent(item.id)}`}
                  alt=""
                  loading="lazy"
                  decoding="async"
                />
              </span>
            ) : (
              <span className="dkOutputGlyph" aria-hidden="true">
                <Icon name={item.kind === "mermaid" ? "model" : "note"} size={20} />
              </span>
            )}
            <span className="dkOutputMeta grow">
              <b>{outputTitle(item)}</b>
              <small>
                <span className="dkTag">{outputBadge(item)}</span>
                {[item.sessionTitle, agoLabel(item.createdAt, now)].filter(Boolean).join(" · ")}
              </small>
            </span>
            <Icon name="right" size={16} />
          </button>
        ))}
      </div>
      {button}
    </DeckSectionBox>
  );
}
