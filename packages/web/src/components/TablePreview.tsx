import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { Icon } from "./Icon";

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
  const titleId = useId();
  const heading = title.trim() || "Table";
  const closeRef = useRef<HTMLButtonElement>(null);
  const [previousFocus] = useState<HTMLElement | null>(
    () => returnFocus ?? (typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null),
  );

  useEffect(() => {
    closeRef.current?.focus();
    return () => previousFocus?.focus?.();
  }, [previousFocus]);

  return (
    <ModalOverlay
      isOpen
      isDismissable
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      className="tablePreviewOverlay"
    >
      <Modal className="tablePreviewModal">
        <Dialog aria-labelledby={titleId} className="tablePreview">
          <div className="tablePreviewBar">
            <span id={titleId} className="tablePreviewTitle">
              {heading}
            </span>
            <button
              ref={closeRef}
              type="button"
              className="tablePreviewClose"
              aria-label="Close table preview"
              onClick={onClose}
            >
              <Icon name="x" size={21} />
            </button>
          </div>
          <div className="replyTableScroll tablePreviewScroll" tabIndex={0}>
            {children}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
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
