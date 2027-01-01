import { useEffect, useId, useRef, useState } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import type { ApiAttachment } from "@tinybots/protocol";
import { attachmentUrl, formatBytes } from "@/lib/attachments";
import { Icon } from "./Icon";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "failed" };

function useAttachmentUrl(
  botId: string,
  attachment: ApiAttachment,
  previewUrl?: string,
): { state: LoadState; retry: () => void } {
  const [state, setState] = useState<LoadState>(() =>
    previewUrl ? { status: "ready", url: previewUrl } : { status: "loading" },
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (previewUrl) {
      setState({ status: "ready", url: previewUrl });
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setState({ status: "loading" });
    fetch(attachmentUrl(botId, attachment.id), {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`attachment request failed (${response.status})`);
        const blob = await response.blob();
        // The effect may have cleaned up while the bytes were downloading; do
        // not create an object URL that nothing can revoke.
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ status: "ready", url: objectUrl });
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === "AbortError") return;
        if (!controller.signal.aborted) setState({ status: "failed" });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, attempt, botId, previewUrl]);

  return { state, retry: () => setAttempt((value) => value + 1) };
}

/** Small thumbnail used by the composer and message bubbles. */
export function AttachmentThumb({
  botId,
  attachment,
  previewUrl,
  size = 44,
}: {
  botId: string;
  attachment: ApiAttachment;
  previewUrl?: string;
  size?: number;
}) {
  const { state, retry } = useAttachmentUrl(botId, attachment, previewUrl);
  if (state.status === "ready") {
    return (
      <img
        className="attachmentThumbImage"
        src={state.url}
        alt={attachment.name}
        width={size}
        height={size}
      />
    );
  }
  if (state.status === "failed") {
    return (
      <span className="attachmentThumbFallback" style={{ width: size, height: size }}>
        <button type="button" aria-label={`Retry image: ${attachment.name}`} onClick={retry}>
          <Icon name="image" size={18} />
        </button>
      </span>
    );
  }
  return (
    <span className="attachmentThumbFallback" style={{ width: size, height: size }} role="status">
      <span className="botImageSpinner" aria-hidden="true" />
    </span>
  );
}

function AttachmentImageCard({
  botId,
  attachment,
}: {
  botId: string;
  attachment: ApiAttachment;
}) {
  const { state, retry } = useAttachmentUrl(botId, attachment);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const titleId = useId();

  return (
    <figure className="attachmentImageFigure">
      <div
        className="attachmentImageFrame"
        style={{
          aspectRatio:
            attachment.width && attachment.height
              ? `${attachment.width} / ${attachment.height}`
              : "4 / 3",
        }}
      >
        {state.status === "loading" ? (
          <div className="attachmentImageState" role="status">
            <span className="botImageSpinner" aria-hidden="true" />
            Loading image…
          </div>
        ) : null}
        {state.status === "failed" ? (
          <div className="attachmentImageState" role="alert">
            <span>Could not load image.</span>
            <button type="button" className="attachmentRetry" onClick={retry}>
              Retry
            </button>
          </div>
        ) : null}
        {state.status === "ready" ? (
          <button
            ref={buttonRef}
            type="button"
            className="attachmentImageButton"
            aria-label={`Open image: ${attachment.name}`}
            onClick={() => setOpen(true)}
          >
            <img src={state.url} alt={attachment.name} />
          </button>
        ) : null}
      </div>
      {open && state.status === "ready" ? (
        <ModalOverlay
          isOpen
          isDismissable
          onOpenChange={(next) => {
            if (!next) {
              setOpen(false);
              buttonRef.current?.focus();
            }
          }}
          className="imageViewerOverlay"
        >
          <Modal className="imageViewerModal">
            <Dialog aria-label={attachment.name} className="imageViewer">
              <div className="imageViewerBar">
                <span id={titleId} className="imageViewerTitle">
                  {attachment.name}
                </span>
                <div className="imageViewerTools">
                  <button
                    type="button"
                    className="imageViewerClose"
                    aria-label="Close image"
                    onClick={() => {
                      setOpen(false);
                      buttonRef.current?.focus();
                    }}
                  >
                    <Icon name="x" size={21} />
                  </button>
                </div>
              </div>
              <div
                className="imageViewerScroll"
                onClick={(event) => {
                  if (event.target === event.currentTarget) setOpen(false);
                }}
              >
                <div className="imageViewerCanvas">
                  <img
                    className="attachmentFullImage"
                    src={state.url}
                    alt={attachment.name}
                  />
                </div>
              </div>
            </Dialog>
          </Modal>
        </ModalOverlay>
      ) : null}
    </figure>
  );
}

function AttachmentVideoCard({
  botId,
  attachment,
}: {
  botId: string;
  attachment: ApiAttachment;
}) {
  const { state, retry } = useAttachmentUrl(botId, attachment);
  const [playbackFailed, setPlaybackFailed] = useState(false);

  useEffect(() => {
    setPlaybackFailed(false);
  }, [attachment.id]);

  if (playbackFailed) {
    // The bytes downloaded but this browser cannot decode the video (codec or
    // container damage). Keep the attachment reachable as a download.
    return (
      <div className="attachmentVideoFallback">
        <p className="attachmentVideoError" role="alert">
          Could not play this video. Download it instead.
        </p>
        <AttachmentFileCard botId={botId} attachment={attachment} />
      </div>
    );
  }

  return (
    <figure className="attachmentVideoFigure">
      <div className="attachmentVideoFrame">
        {state.status === "loading" ? (
          <div className="attachmentImageState" role="status">
            <span className="botImageSpinner" aria-hidden="true" />
            Loading video…
          </div>
        ) : null}
        {state.status === "failed" ? (
          <div className="attachmentImageState" role="alert">
            <span>Could not load video.</span>
            <button type="button" className="attachmentRetry" onClick={retry}>
              Retry
            </button>
          </div>
        ) : null}
        {state.status === "ready" ? (
          <video
            className="attachmentVideo"
            src={state.url}
            controls
            playsInline
            preload="metadata"
            aria-label={attachment.name}
            onError={() => setPlaybackFailed(true)}
          />
        ) : null}
      </div>
      <figcaption className="attachmentVideoCaption">
        <Icon name="video" size={14} />
        <b title={attachment.name}>{attachment.name}</b>
        <small>{formatBytes(attachment.size)}</small>
      </figcaption>
    </figure>
  );
}

async function downloadAttachment(botId: string, attachment: ApiAttachment): Promise<void> {
  const response = await fetch(attachmentUrl(botId, attachment.id), {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = attachment.name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function AttachmentFileCard({
  botId,
  attachment,
}: {
  botId: string;
  attachment: ApiAttachment;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="attachmentFileWrap">
      <button
        type="button"
        className="attachmentFileCard"
        aria-label={`Download ${attachment.name}`}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          void downloadAttachment(botId, attachment)
            .catch((cause: unknown) => {
              setError(cause instanceof Error ? cause.message : "Could not download the file.");
            })
            .finally(() => setBusy(false));
        }}
      >
        <span className="attachmentFileIcon" aria-hidden="true">
          <Icon name="file" size={19} />
        </span>
        <span className="attachmentFileMeta">
          <b>{attachment.name}</b>
          <small>
            {formatBytes(attachment.size)} · {attachment.mimeType}
          </small>
        </span>
        <span className="attachmentDownloadIcon" aria-hidden="true">
          <Icon name={busy ? "retry" : "download"} size={16} className={busy ? "metaSpin" : undefined} />
        </span>
      </button>
      {error ? (
        <span className="attachmentFileError" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function MessageAttachments({
  botId,
  attachments,
}: {
  botId: string;
  attachments: readonly ApiAttachment[];
}) {
  if (attachments.length === 0) return null;
  const images = attachments.filter((item) => item.kind === "image");
  const videos = attachments.filter((item) => item.kind === "video");
  const files = attachments.filter((item) => item.kind === "file");
  return (
    <div className="messageAttachments">
      {images.length > 0 ? (
        <div className={`attachmentImageGrid${images.length > 1 ? " many" : ""}`}>
          {images.map((image) => (
            <AttachmentImageCard key={image.id} botId={botId} attachment={image} />
          ))}
        </div>
      ) : null}
      {videos.length > 0 ? (
        <div className="attachmentVideoList">
          {videos.map((video) => (
            <AttachmentVideoCard key={video.id} botId={botId} attachment={video} />
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="attachmentFileList">
          {files.map((file) => (
            <AttachmentFileCard key={file.id} botId={botId} attachment={file} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
