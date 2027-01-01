import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { Icon } from "./Icon";

export function TableFullscreenPreview({
  title,
  onClose,
  children,
  stickyHeader = true,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Reply tables keep their heading visible; Markdown headings can be any height, so they scroll away. */
  stickyHeader?: boolean;
}) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [previousFocus] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null,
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
        <Dialog
          aria-labelledby={titleId}
          className={stickyHeader ? "tablePreview" : "tablePreview tablePreviewNoStickyHeader"}
        >
          <div className="tablePreviewBar">
            <span id={titleId} className="tablePreviewTitle">
              {title}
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
  onPress: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      className="tablePreviewButton"
      aria-label={label ? `Fullscreen table preview: ${label}` : "Fullscreen table preview"}
      aria-haspopup="dialog"
      title="Fullscreen preview"
      onClick={onPress}
    >
      <Icon name="expand" size={16} />
    </button>
  );
}
