import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { ResourceFullscreenOverlay } from "./ResourceFullscreenOverlay";

export function TableFullscreenPreview({
  title,
  onClose,
  children,
  returnFocus,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** The button that opened the preview. Safari does not focus buttons on click. */
  returnFocus?: HTMLElement | null;
}) {
  return (
    <ResourceFullscreenOverlay
      title={title}
      fallbackTitle="Table"
      closeLabel="Close table preview"
      variant="table"
      dialogClassName="tablePreview"
      closeClassName="tablePreviewClose"
      bodyClassName="replyTableScroll tablePreviewScroll"
      bodyTabIndex={0}
      returnFocus={returnFocus}
      onClose={onClose}
    >
      {children}
    </ResourceFullscreenOverlay>
  );
}

export function TablePreviewButton({
  onPress,
  label,
}: {
  onPress: (trigger: HTMLButtonElement) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      className="tablePreviewButton"
      aria-label={label ? `Fullscreen table preview: ${label}` : "Fullscreen table preview"}
      aria-haspopup="dialog"
      title="Fullscreen preview"
      onClick={(event) => onPress(event.currentTarget)}
    >
      <Icon name="expand" size={16} />
    </button>
  );
}
