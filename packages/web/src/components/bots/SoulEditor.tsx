import { useEffect, useRef, useState } from "react";
import { MAX_BOT_SOUL_CHARS, SOUL_TEMPLATES } from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import {
  editSection,
  newSection,
  soulDraft,
  soulDraftText,
  type SoulDraftSection,
} from "@/lib/soul-draft";
import { cn } from "@/lib/utils";
import { Icon } from "../Icon";

/** The soul as sections. Nothing is saved here; the page saves the draft. */
export function SoulEditor({
  sections,
  onChange,
}: {
  sections: SoulDraftSection[];
  onChange: (sections: SoulDraftSection[]) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<number | null>(null);
  /** The owner's own text, kept while they try starting points. */
  const [own, setOwn] = useState<SoulDraftSection[] | null>(null);
  const text = soulDraftText(sections);
  const template = SOUL_TEMPLATES.find((item) => item.soul === text.trim());
  const whole = sections.length === 1 && sections[0]!.opening;

  useEffect(() => {
    if (focusKey === null) return;
    root.current?.querySelector<HTMLElement>(`[data-section="${focusKey}"] input`)?.focus();
    setFocusKey(null);
  }, [focusKey]);

  function pick(soul: string): void {
    if (!template) setOwn(sections);
    onChange(soulDraft(soul, []));
  }

  function add(): void {
    const section = newSection();
    onChange([...sections, section]);
    setFocusKey(section.key);
  }

  function remove(key: number): void {
    onChange(sections.filter((section) => section.key !== key));
    root.current?.querySelector<HTMLElement>("[data-add-section]")?.focus();
  }

  return (
    <div
      className="soulEditor"
      ref={root}
      {...(whole ? {} : { role: "group", "aria-label": "Soul instructions" })}
    >
      <div className="botPageSection">Soul</div>
      <div className="soulTemplates" role="group" aria-label="Start from">
        <span>Start from</span>
        {SOUL_TEMPLATES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={cn("soulChip", template === item && "on")}
            aria-pressed={template === item}
            onClick={() => pick(item.soul)}
          >
            {item.label}
          </button>
        ))}
        {template && own ? (
          <button type="button" className="soulChip" onClick={() => onChange(own)}>
            Back to my text
          </button>
        ) : null}
      </div>

      {sections.map((section) => {
        const name = section.opening ? "Opening" : section.title.trim() || "New section";
        return (
          <div
            className={cn("soulSection", section.locked && "locked")}
            key={section.key}
            data-section={section.key}
          >
            <div className="soulSectionHead">
              {section.opening ? (
                <b className="grow">{whole ? "Instructions" : "Opening"}</b>
              ) : (
                <input
                  className="grow"
                  aria-label="Section name"
                  placeholder="Section name"
                  maxLength={60}
                  value={section.title}
                  onChange={(event) =>
                    onChange(editSection(sections, section.key, { title: event.target.value }))
                  }
                />
              )}
              <button
                type="button"
                className={cn("soulChip", section.locked && "on")}
                aria-pressed={section.locked}
                aria-label={`Lock ${name}`}
                onClick={() =>
                  onChange(
                    sections.map((item) =>
                      item.key === section.key ? { ...item, locked: !item.locked } : item,
                    ),
                  )
                }
              >
                {section.locked ? <Icon name="lock" size={13} /> : null}
                {section.locked ? "Locked" : "Lock"}
              </button>
              {whole ? null : (
                <button
                  type="button"
                  className="soulRemove"
                  aria-label={`Remove ${name}`}
                  title="Remove"
                  onClick={() => remove(section.key)}
                >
                  <Icon name="x" size={15} />
                </button>
              )}
            </div>
            <textarea
              aria-label={whole ? "Soul instructions" : `${name} text`}
              rows={whole ? 4 : 2}
              value={section.body}
              onChange={(event) =>
                onChange(editSection(sections, section.key, { body: event.target.value }))
              }
            />
          </div>
        );
      })}

      <div className="soulFoot">
        <Button className="pill" data-add-section="" onPress={add}>
          <Icon name="plus" size={15} />
          Add section
        </Button>
        {sections.some((section) => section.locked) ? (
          <Button
            className="pill"
            onPress={() => onChange(sections.map((section) => ({ ...section, locked: false })))}
          >
            Unlock all
          </Button>
        ) : null}
        <small>Only you can change locked sections. Your bot may change the others.</small>
        <small className="botPageCount">
          {[...text].length} / {MAX_BOT_SOUL_CHARS}
        </small>
      </div>
    </div>
  );
}
