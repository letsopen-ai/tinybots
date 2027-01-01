import { useEffect, useId, useRef, type ReactNode } from "react";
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
  const restoreTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (restoreTimer.current !== null) {
      clearTimeout(restoreTimer.current);
      restoreTimer.current = null;
    }
    const target = returnFocus ?? (document.activeElement as HTMLElement | null);
    closeRef.current?.focus();
    return () => {
      if (!target) return;
      // React Aria releases the inert background in its own cleanup. Focus on
      // the next task so browsers do not ignore the call while it is still inert.
      restoreTimer.current = setTimeout(() => {
        restoreTimer.current = null;
        if (target.isConnected) target.focus();
      }, 0);
    };
  }, []);

  return (
    <ModalOverlay
      isOpen
      isDismissable
      // React Aria restores focus only after the background is no longer inert;
      // return to the button that opened the preview even when it was not focused.
      restoreFocus={(details) => returnFocus ?? details.defaultTarget}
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
