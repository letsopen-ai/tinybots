import { useEffect, useId, useRef, type ReactNode } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { Icon } from "./Icon";

export type ResourceFullscreenVariant = "table" | "document" | "image" | "video" | "frame";

export interface ResourceFullscreenOverlayProps {
  title: string;
  fallbackTitle?: string;
  closeLabel?: string;
  onClose: () => void;
  children: ReactNode;
  /** The button that opened the preview. Safari does not focus buttons on click. */
  returnFocus?: HTMLElement | null;
  variant?: ResourceFullscreenVariant;
  /** Clicking the empty dark backdrop closes the overlay (used for images). */
  closeOnBackdropClick?: boolean;
  dialogClassName?: string;
  closeClassName?: string;
  bodyClassName?: string;
  bodyTabIndex?: number;
}

export function ResourceFullscreenOverlay({
  title,
  fallbackTitle = "Preview",
  closeLabel,
  onClose,
  children,
  returnFocus,
  variant = "document",
  closeOnBackdropClick = false,
  dialogClassName,
  closeClassName,
  bodyClassName,
  bodyTabIndex,
}: ResourceFullscreenOverlayProps) {
  const titleId = useId();
  const heading = title.trim() || fallbackTitle;
  const resolvedCloseLabel = closeLabel ?? `Close ${heading} preview`;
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
      className={`resourceFullscreenOverlay${variant === "table" ? " tablePreviewOverlay" : ""}`}
    >
      <Modal className={`resourceFullscreenModal${variant === "table" ? " tablePreviewModal" : ""}`}>
        <Dialog
          aria-labelledby={titleId}
          className={`resourceFullscreen${dialogClassName ? ` ${dialogClassName}` : ""}`}
        >
          <div className={`resourceFullscreenBar${variant === "table" ? " tablePreviewBar" : ""}`}>
            <span
              id={titleId}
              className={`resourceFullscreenTitle${variant === "table" ? " tablePreviewTitle" : ""}`}
            >
              {heading}
            </span>
            <button
              ref={closeRef}
              type="button"
              className={`resourceFullscreenClose${closeClassName ? ` ${closeClassName}` : ""}`}
              aria-label={resolvedCloseLabel}
              title="Close"
              onClick={onClose}
            >
              <Icon name="x" size={21} />
            </button>
          </div>
          <div
            className={`resourceFullscreenBody resourceFullscreenBody-${variant}${bodyClassName ? ` ${bodyClassName}` : ""}`}
            {...(bodyTabIndex !== undefined ? { tabIndex: bodyTabIndex } : {})}
            onClick={
              closeOnBackdropClick
                ? (event) => {
                    if (event.target === event.currentTarget) onClose();
                  }
                : undefined
            }
          >
            {children}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
