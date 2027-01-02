import {
  type ClipboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Button as AriaButton,
  Menu,
  MenuItem,
  MenuTrigger,
  Popover,
} from "react-aria-components";
import { findKeyInText } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { getActiveBot, getActiveSession } from "@/lib/store";
import {
  clipboardImageFiles,
  snapshotClipboardImageData,
  type ExistingAttachmentBytes,
} from "@/lib/clipboard-images";
import { enqueueClipboardPaste, pendingClipboardPastes, subscribePasteQueue } from "@/lib/paste-queue";
import { PASTE_CUT_NOTE, usePasteLimit } from "@/lib/paste-limit";
import {
  FILE_ACCEPT,
  IMAGE_ACCEPT,
  VIDEO_ACCEPT,
  formatBytes,
  hasReadyAttachments,
  type PendingAttachment,
} from "@/lib/attachments";
import { COARSE_POINTER_QUERY, useMediaQuery } from "@/lib/useMediaQuery";
import { AttachmentThumb } from "./ChatAttachments";
import { Icon } from "./Icon";

/** The message box, shared by a chat and the Deck. */
export function ComposerBox({
  botId,
  botName,
  label = "Message",
  placeholder,
  value,
  disabled = false,
  working = false,
  onChange,
  onSubmit,
  attachments = [],
  attachmentError = null,
  allowAttachments = false,
  pasteSessionId,
  getExistingAttachmentBytes,
  onAddFiles,
  onRemoveAttachment,
  onRetryAttachment,
}: {
  botId?: string;
  botName: string;
  label?: string;
  placeholder: string;
  value: string;
  /** Blocks sending. Typing stays possible. */
  disabled?: boolean;
  /** True while this chat has an active run: shows the Queue (Enter) control. */
  working?: boolean;
  onChange: (text: string) => void;
  onSubmit: (text: string) => void;
  attachments?: readonly PendingAttachment[];
  attachmentError?: string | null;
  /** Chat composer shows the attachment chooser (Deck omits it). */
  allowAttachments?: boolean;
  /** Session owning pasted images; pending reads block only this chat's composer. */
  pasteSessionId?: string;
  /** Reads the current pending-attachment budget when a queued paste runs. */
  getExistingAttachmentBytes?: () => ExistingAttachmentBytes;
  onAddFiles?: (files: File[]) => void;
  onRemoveAttachment?: (localId: string) => void;
  onRetryAttachment?: (localId: string) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const attachButtonRef = useRef<HTMLButtonElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const restoreAttachFocusRef = useRef(false);
  const pastedKey = useMemo(() => findKeyInText(value), [value]);
  const hasText = value.trim().length > 0;
  const readyAttachments = hasReadyAttachments(attachments);
  const attachmentsBlocked = attachments.length > 0 && !readyAttachments;
  const pasteScope = pasteSessionId ?? "__composer__";
  const pastePending = useSyncExternalStore(
    subscribePasteQueue,
    () => pendingClipboardPastes(pasteScope) > 0,
    () => false,
  );
  const sendDisabled = disabled || attachmentsBlocked || pastePending;
  const hasContent = hasText || readyAttachments;
  const { pasteCut, pasteProps } = usePasteLimit(value);
  const coarsePointer = useMediaQuery(COARSE_POINTER_QUERY);

  useEffect(() => {
    if (attachMenuOpen || !restoreAttachFocusRef.current) return;
    restoreAttachFocusRef.current = false;
    attachButtonRef.current?.focus();
  }, [attachMenuOpen]);

  function handleAttachOpenChange(open: boolean): void {
    // Focus restoration is explicit: only keyboard Escape and choosing an item
    // set restoreAttachFocusRef. Outside pointer dismissal must leave focus on
    // whatever the user clicked (e.g. the message textarea) so typing continues.
    setAttachMenuOpen(open);
  }

  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || 24;
    const maxHeight = lineHeight * 8;
    const nextHeight = Math.min(element.scrollHeight, maxHeight);
    element.style.height = `${Math.max(lineHeight, nextHeight)}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [value]);

  function submit(): void {
    if (sendDisabled) return;
    const text = value.trim();
    if (text || readyAttachments) onSubmit(text);
  }

  function pickFiles(input: HTMLInputElement | null, event: React.ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length > 0) onAddFiles?.(files);
    void input;
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    // Keep the existing text paste-length accounting first. We never cancel
    // the event: text in a mixed text+image clipboard still pastes normally.
    pasteProps.onPaste(event);
    if (disabled || !allowAttachments || !onAddFiles) return;
    const addFiles = onAddFiles;
    // Capture the File references before the event returns; the budget is read
    // only when this paste's turn in the session queue arrives.
    const snapshot = snapshotClipboardImageData(event.clipboardData);
    enqueueClipboardPaste(pasteScope, async () => {
      try {
        const pending = attachmentsRef.current;
        const existing = getExistingAttachmentBytes?.() ?? {
          count: pending.length,
          bytes: pending.reduce((sum, item) => sum + item.size, 0),
        };
        const images = await clipboardImageFiles(snapshot, { existing });
        if (images.length > 0) addFiles(images);
      } catch {
        // A failed clipboard read leaves text pasting untouched.
      }
    });
  }

  return (
    <>
      {pastedKey ? (
        <p className="composerWarning" role="status">
          This looks like a {pastedKey.provider} key. Keep it out of the chat: ask {botName} for a
          secure card instead.
        </p>
      ) : null}
      {pasteCut ? (
        <p className="composerWarning" role="status">
          {PASTE_CUT_NOTE}
        </p>
      ) : null}
      {attachments.length > 0 ? (
        <div
          className={`composerAttachments${attachments.length <= 2 ? " wrap" : ""}`}
          aria-label="Pending attachments"
        >
          {attachments.map((item) => {
            const attachment =
              item.attachment ?? {
                id: item.localId,
                name: item.name,
                mimeType: item.mimeType,
                size: item.size,
                kind: item.kind,
                createdAt: 0,
              };
            const statusLabel =
              item.status === "uploading"
                ? "Uploading…"
                : item.status === "error"
                  ? "Upload failed"
                  : "Ready";
            return (
              <div
                key={item.localId}
                className={`composerAttachment ${item.status}`}
                data-status={item.status}
              >
                {item.kind === "image" && (item.previewUrl || item.attachment) ? (
                  <AttachmentThumb
                    botId={botId ?? ""}
                    attachment={attachment}
                    {...(item.previewUrl ? { previewUrl: item.previewUrl } : {})}
                  />
                ) : (
                  <span className="composerAttachmentFile" aria-hidden="true">
                    <Icon
                      name={
                        item.kind === "image"
                          ? "image"
                          : item.kind === "video"
                            ? "video"
                            : "file"
                      }
                      size={18}
                    />
                  </span>
                )}
                <span className="composerAttachmentMeta">
                  <b title={item.name}>{item.name}</b>
                  <small>
                    {formatBytes(item.size)} · {statusLabel}
                  </small>
                  {item.status === "error" && item.error ? (
                    <small className="composerAttachmentError" role="alert">
                      {item.error}
                    </small>
                  ) : null}
                </span>
                {item.status === "error" && onRetryAttachment ? (
                  <button
                    type="button"
                    className="composerAttachmentAction"
                    aria-label={`Retry upload: ${item.name}`}
                    title="Retry upload"
                    onClick={() => onRetryAttachment(item.localId)}
                  >
                    <Icon name="retry" size={14} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="composerAttachmentRemove"
                  aria-label={`Remove attachment: ${item.name}`}
                  title="Remove attachment"
                  onClick={() => onRemoveAttachment?.(item.localId)}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {attachmentError ? (
        <p className="composerError" role="alert">
          {attachmentError}
        </p>
      ) : null}
      <form
        id="composer"
        className={working ? "working" : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={textareaRef}
          id="message"
          rows={1}
          {...pasteProps}
          onPaste={handlePaste}
          aria-label={label}
          autoComplete="off"
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            if (event.shiftKey) return;
            const native = event.nativeEvent as KeyboardEvent & { keyCode?: number };
            if (native.isComposing || composingRef.current || native.keyCode === 229) return;
            if (coarsePointer) return;
            event.preventDefault();
            submit();
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />
        {allowAttachments ? (
          <>
            <input
              ref={imageInputRef}
              type="file"
              className="srOnly"
              accept={IMAGE_ACCEPT}
              multiple
              tabIndex={-1}
              aria-label="Choose images"
              onChange={(event) => pickFiles(imageInputRef.current, event)}
            />
            <input
              ref={videoInputRef}
              type="file"
              className="srOnly"
              accept={VIDEO_ACCEPT}
              multiple
              tabIndex={-1}
              aria-label="Choose videos"
              onChange={(event) => pickFiles(videoInputRef.current, event)}
            />
            <input
              ref={fileInputRef}
              type="file"
              className="srOnly"
              accept={FILE_ACCEPT}
              multiple
              tabIndex={-1}
              aria-label="Choose files"
              onChange={(event) => pickFiles(fileInputRef.current, event)}
            />
            <MenuTrigger isOpen={attachMenuOpen} onOpenChange={handleAttachOpenChange}>
              <AriaButton
                ref={attachButtonRef}
                className="composerAttach"
                aria-label="Add attachment"
                isDisabled={disabled}
              >
                <Icon name="plus" size={18} />
              </AriaButton>
              <Popover
                placement="top start"
                offset={8}
                className="composerChooser"
                isNonModal
              >
                <div
                  onKeyDownCapture={(event) => {
                    if (event.key === "Escape") restoreAttachFocusRef.current = true;
                  }}
                >
                  <Menu
                    className="composerChooserMenu"
                    aria-label="Add attachment"
                    onAction={(key) => {
                      // Choosing a picker is a deliberate menu action: return focus
                      // to the plus button after closing.
                      restoreAttachFocusRef.current = true;
                      if (key === "image") imageInputRef.current?.click();
                      else if (key === "video") videoInputRef.current?.click();
                      else if (key === "file") fileInputRef.current?.click();
                    }}
                  >
                    <MenuItem id="image" textValue="Image" className="composerChooserItem">
                      <Icon name="image" size={16} />
                      <span>Image</span>
                    </MenuItem>
                    <MenuItem id="video" textValue="Video" className="composerChooserItem">
                      <Icon name="video" size={16} />
                      <span>Video</span>
                    </MenuItem>
                    <MenuItem id="file" textValue="File" className="composerChooserItem">
                      <Icon name="file" size={16} />
                      <span>File</span>
                    </MenuItem>
                  </Menu>
                </div>
              </Popover>
            </MenuTrigger>
          </>
        ) : null}
        {working ? (
          <div className="composerActions">
            <button
              type="submit"
              className="composerAction composerQueue"
              aria-label="Queue message"
              title={coarsePointer ? "Queue message" : "Queue message (Enter)"}
              disabled={sendDisabled || !hasContent}
            >
              <Icon name="queue" size={15} />
              <span>Queue</span>
            </button>
          </div>
        ) : (
          <button
            type="submit"
            className="round send"
            aria-label="Send message"
            disabled={sendDisabled}
          >
            <Icon name="up" size={23} />
          </button>
        )}
      </form>
    </>
  );
}

export function Composer() {
  const state = useAppState();
  const store = useAppStore();
  const bot = getActiveBot(state);
  const session = getActiveSession(state);
  const hasRun = (session.run ?? null) !== null;
  const sending = session.sending === true;
  const offline = state.mode === "live" && state.online === false;

  return (
    <ComposerBox
      botId={bot.id}
      botName={bot.name}
      allowAttachments
      pasteSessionId={session.id}
      getExistingAttachmentBytes={() => {
        const current = store
          .getState()
          .sessions.find((candidate) => candidate.id === session.id);
        const pending = current?.pendingAttachments ?? [];
        return {
          count: pending.length,
          bytes: pending.reduce((sum, item) => sum + item.size, 0),
        };
      }}
      attachments={session.pendingAttachments ?? []}
      attachmentError={session.attachmentError ?? null}
      onAddFiles={(files) => store.attachFiles(session.id, files)}
      onRemoveAttachment={(localId) => store.removePendingAttachment(session.id, localId)}
      onRetryAttachment={(localId) => store.retryPendingAttachment(session.id, localId)}
      placeholder={
        hasRun
          ? "Queue your next message…"
          : sending
            ? "Sending…"
            : bot.delegateToCodex
              ? "Delegate to Codex…"
              : `Message ${bot.name}…`
      }
      value={session.draft}
      working={hasRun}
      disabled={offline || sending}
      onChange={(text) => store.setDraft(session.id, text)}
      onSubmit={(text) => {
        store.sendMessage(text, session.id, hasRun ? "queue" : undefined);
        window.dispatchEvent(new Event("tinybots:composer-send"));
      }}
    />
  );
}
