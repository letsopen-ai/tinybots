import { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import type { SharedFileKind } from "@tinybots/protocol";
import { Icon, type IconName } from "@/components/Icon";
import { Markdown } from "@/components/Markdown";
import { ReplyActionContext } from "./context";
import type { ReplyProps } from "./text";

/** Guard against freezing the tab on huge Markdown/text previews. */
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

export interface SharedFileMetaResponse {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  kind: SharedFileKind;
  mtimeMs: number;
  durationMs: number | null;
  online: boolean;
  fileRelay: boolean;
}

type MetaState =
  | { status: "idle" | "no_host" | "streaming" | "loading" | "not_found" | "error" }
  | { status: "ready"; meta: SharedFileMetaResponse };

type PreviewTextState =
  | { status: "idle" | "loading" | "too_large" | "not_found" | "error" }
  | { status: "ready"; text: string };

export function fileStreamUrl(botId: string, fileId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/files/${encodeURIComponent(fileId)}`;
}

export function fileDownloadUrl(botId: string, fileId: string): string {
  return `${fileStreamUrl(botId, fileId)}?download=1`;
}

export function filePreviewUrl(botId: string, fileId: string): string {
  return `${fileStreamUrl(botId, fileId)}/preview`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  const totalSeconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSec = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSec}`;
  }
  return `${minutes}:${paddedSec}`;
}

const KIND_LABELS: Record<SharedFileKind, string> = {
  audio: "Audio",
  video: "Video",
  image: "Image",
  pdf: "PDF",
  html: "HTML",
  markdown: "Markdown",
  text: "Text",
  other: "File",
};

const KIND_ICONS: Record<SharedFileKind, IconName> = {
  audio: "audio",
  video: "video",
  image: "image",
  pdf: "file",
  html: "code",
  markdown: "note",
  text: "note",
  other: "file",
};

const PREVIEWABLE_KINDS: ReadonlySet<SharedFileKind> = new Set([
  "audio",
  "video",
  "image",
  "pdf",
  "html",
  "markdown",
  "text",
]);

function inferKind(
  metaKind?: SharedFileKind,
  propKind?: SharedFileKind,
  mime?: string,
  name?: string,
): SharedFileKind {
  if (metaKind) return metaKind;
  if (propKind) return propKind;
  const cleanMime = (mime ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (cleanMime.startsWith("audio/")) return "audio";
  if (cleanMime.startsWith("video/")) return "video";
  if (cleanMime.startsWith("image/")) return "image";
  if (cleanMime === "application/pdf") return "pdf";
  if (cleanMime === "text/html" || cleanMime === "application/xhtml+xml") return "html";
  if (cleanMime === "text/markdown") return "markdown";
  if (cleanMime.startsWith("text/")) return "text";
  const lower = (name ?? "").toLowerCase();
  if (/\.(mp3|wav|m4a|ogg|opus|flac|aac)$/.test(lower)) return "audio";
  if (/\.(mp4|webm|mov|m4v)$/.test(lower)) return "video";
  if (/\.(png|jpe?g|gif|webp)$/.test(lower)) return "image";
  if (lower.endsWith(".pdf")) return "pdf";
  if (/\.(html?|xhtml)$/.test(lower)) return "html";
  if (/\.(md|markdown)$/.test(lower)) return "markdown";
  if (/\.(txt|log|csv|json)$/.test(lower)) return "text";
  return "other";
}

function isValidMetaResponse(value: unknown): value is SharedFileMetaResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.fileId === "string" &&
    typeof obj.name === "string" &&
    typeof obj.mime === "string" &&
    typeof obj.size === "number" &&
    typeof obj.kind === "string" &&
    typeof obj.online === "boolean" &&
    typeof obj.fileRelay === "boolean"
  );
}

function useSharedFileMeta(
  botId: string | undefined,
  fileId: string,
  live: boolean,
  skip = false,
): { state: MetaState; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MetaState>(() =>
    skip ? { status: "idle" } : live ? { status: "streaming" } : botId ? { status: "loading" } : { status: "no_host" },
  );

  useEffect(() => {
    if (skip) {
      setState({ status: "idle" });
      return;
    }
    if (live) {
      setState({ status: "streaming" });
      return;
    }
    if (!botId) {
      setState({ status: "no_host" });
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(`${fileStreamUrl(botId, fileId)}/meta`, {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 404 || response.status === 403) {
          setState({ status: "not_found" });
          return;
        }
        if (!response.ok) {
          setState({ status: "error" });
          return;
        }
        const data: unknown = await response.json();
        if (!isValidMetaResponse(data)) {
          setState({ status: "error" });
          return;
        }
        setState({ status: "ready", meta: data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: "error" });
      });
    return () => controller.abort();
  }, [botId, fileId, live, skip, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, retry };
}

function StatusPill({ online }: { online: boolean }) {
  return (
    <span className={`replyMediaStatus ${online ? "isOnline" : "isOffline"}`}>
      <span className="replyMediaDot" aria-hidden="true" />
      {online ? "Online" : "Offline"}
    </span>
  );
}

interface ReplyAudioInnerProps extends ReplyProps<"Audio"> {
  /** Reuse already-fetched metadata when embedded inside a `File` card. */
  prefetchedMeta?: SharedFileMetaResponse;
  embedded?: boolean;
}

export function ReplyAudio({
  fileId,
  title,
  caption,
  durationMs,
  prefetchedMeta,
  embedded = false,
}: ReplyAudioInnerProps) {
  const context = useContext(ReplyActionContext);
  const botId = context?.botId;
  const live = context?.live === true;
  const { state: fetchedState, retry } = useSharedFileMeta(
    botId,
    fileId,
    live,
    Boolean(prefetchedMeta),
  );
  const state: MetaState = prefetchedMeta
    ? { status: "ready", meta: prefetchedMeta }
    : fetchedState;

  const [playbackError, setPlaybackError] = useState(false);
  const [loadedDurationMs, setLoadedDurationMs] = useState<number | null>(null);
  const [playerKey, setPlayerKey] = useState(0);
  const labelId = useId();

  const meta = state.status === "ready" ? state.meta : undefined;
  const displayTitle = title ?? meta?.name ?? "Audio clip";
  const displayDurationMs = loadedDurationMs ?? meta?.durationMs ?? durationMs ?? null;
  const sizeLabel = meta ? formatBytes(meta.size) : "";
  const durationLabel = displayDurationMs !== null ? formatDurationMs(displayDurationMs) : "";
  const src = botId ? fileStreamUrl(botId, fileId) : "";
  const downloadHref = botId ? fileDownloadUrl(botId, fileId) : "";
  const canPlay = Boolean(botId && !live && meta && meta.fileRelay && meta.online);

  const retryPlayback = () => {
    setPlaybackError(false);
    setPlayerKey((n) => n + 1);
  };

  return (
    <section
      className={`replyMedia replyAudio replyWide${embedded ? " isEmbedded" : ""}`}
      aria-labelledby={labelId}
      data-kind="audio"
    >
      {!embedded ? (
        <div className="replyMediaHead">
          <div className="replyMediaIcon replyMediaIcon-audio" aria-hidden="true">
            <Icon name="audio" size={18} />
          </div>
          <div className="replyMediaMeta">
            <div className="replyMediaTitle" id={labelId}>
              {displayTitle}
            </div>
            <div className="replyMediaSub">
              {meta?.name && title && meta.name !== title ? <span>{meta.name}</span> : null}
              {sizeLabel ? <span>{sizeLabel}</span> : null}
              {durationLabel ? <span className="replyMediaDuration">{durationLabel}</span> : null}
              {meta ? <StatusPill online={meta.online} /> : null}
            </div>
          </div>
          {canPlay ? (
            <a
              className="replyMediaBtn replyMediaBtnGhost"
              href={downloadHref}
              download={meta?.name ?? displayTitle}
              aria-label={`Download ${displayTitle}`}
            >
              <Icon name="download" size={15} />
              <span>Download</span>
            </a>
          ) : null}
        </div>
      ) : (
        <span id={labelId} className="sr-only">
          {displayTitle}
        </span>
      )}

      {caption && !embedded ? <p className="replyMediaCaption">{caption}</p> : null}

      {state.status === "loading" ? (
        <p className="replyMediaNote" role="status">
          Checking audio…
        </p>
      ) : state.status === "no_host" ? (
        <p className="replyMediaNote" role="status">
          Open in a live chat to play this audio.
        </p>
      ) : state.status === "streaming" ? (
        <p className="replyMediaNote" role="status">
          Preparing audio…
        </p>
      ) : state.status === "not_found" ? (
        <p className="replyMediaNote replyMediaNoteError" role="status">
          This audio is no longer available.
        </p>
      ) : state.status === "error" ? (
        <div className="replyMediaBanner" role="status">
          <span>Couldn't check this audio.</span>
          <button type="button" className="replyChip" onClick={retry}>
            Try again
          </button>
        </div>
      ) : meta && !meta.fileRelay ? (
        <p className="replyMediaNote replyMediaNoteWarn" role="status">
          Update desktop app to play this file
        </p>
      ) : meta && !meta.online ? (
        <p className="replyMediaNote replyMediaNoteWarn" role="status">
          Computer offline — come back when online
        </p>
      ) : canPlay ? (
        <div className="replyAudioPlayer">
          {playbackError ? (
            <div className="replyMediaBanner" role="status">
              <span>Couldn't play this audio.</span>
              <button type="button" className="replyChip" onClick={retryPlayback}>
                Try again
              </button>
            </div>
          ) : (
            <audio
              key={playerKey}
              className="replyAudioElement"
              src={src}
              controls
              preload="metadata"
              aria-label={displayTitle}
              onLoadedMetadata={(event) => {
                const dur = event.currentTarget.duration;
                if (Number.isFinite(dur) && dur >= 0) {
                  setLoadedDurationMs(Math.round(dur * 1000));
                }
              }}
              onError={() => setPlaybackError(true)}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}

function MarkdownTextPreview({
  botId,
  fileId,
  kind,
  sizeHint,
  downloadHref,
  displayName,
}: {
  botId: string;
  fileId: string;
  kind: "markdown" | "text";
  sizeHint: number | null;
  downloadHref: string;
  displayName: string;
}) {
  const [textState, setTextState] = useState<PreviewTextState>(() =>
    sizeHint !== null && sizeHint > MAX_TEXT_PREVIEW_BYTES
      ? { status: "too_large" }
      : { status: "loading" },
  );

  useEffect(() => {
    if (sizeHint !== null && sizeHint > MAX_TEXT_PREVIEW_BYTES) {
      setTextState({ status: "too_large" });
      return;
    }
    const controller = new AbortController();
    setTextState({ status: "loading" });
    fetch(fileStreamUrl(botId, fileId), {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 404 || response.status === 403) {
          setTextState({ status: "not_found" });
          return;
        }
        if (response.status === 413) {
          setTextState({ status: "too_large" });
          return;
        }
        if (!response.ok) {
          setTextState({ status: "error" });
          return;
        }
        const rawLength = response.headers.get("content-length");
        if (rawLength && Number(rawLength) > MAX_TEXT_PREVIEW_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          setTextState({ status: "too_large" });
          return;
        }
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > MAX_TEXT_PREVIEW_BYTES) {
          setTextState({ status: "too_large" });
          return;
        }
        setTextState({ status: "ready", text });
      })
      .catch(() => {
        if (!controller.signal.aborted) setTextState({ status: "error" });
      });
    return () => controller.abort();
  }, [botId, fileId, sizeHint]);

  if (textState.status === "loading") {
    return (
      <p className="replyMediaNote" role="status">
        Loading preview…
      </p>
    );
  }
  if (textState.status === "too_large") {
    return (
      <div className="replyMediaBanner" role="status">
        <span>This file is too large to preview here. Download it to view.</span>
        <a className="replyMediaBtn" href={downloadHref} download={displayName}>
          <Icon name="download" size={15} />
          <span>Download</span>
        </a>
      </div>
    );
  }
  if (textState.status === "not_found") {
    return (
      <p className="replyMediaNote replyMediaNoteError" role="status">
        This file is no longer available.
      </p>
    );
  }
  if (textState.status === "error") {
    return (
      <p className="replyMediaNote replyMediaNoteError" role="status">
        Couldn't load the preview. Download it instead.
      </p>
    );
  }
  if (textState.status !== "ready") return null;

  return kind === "markdown" ? (
    <div className="replyMediaMarkdown" tabIndex={0}>
      <Markdown text={textState.text} />
    </div>
  ) : (
    <pre className="replyMediaText" tabIndex={0}>
      {textState.text}
    </pre>
  );
}

export function ReplyFile({ fileId, name, caption, kind: propKind, size, mime }: ReplyProps<"File">) {
  const context = useContext(ReplyActionContext);
  const botId = context?.botId;
  const live = context?.live === true;
  const { state, retry } = useSharedFileMeta(botId, fileId, live);
  const [expanded, setExpanded] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const titleId = useId();
  const previewBtnRef = useRef<HTMLButtonElement>(null);

  const meta = state.status === "ready" ? state.meta : undefined;
  const kind = inferKind(meta?.kind, propKind, meta?.mime ?? mime, meta?.name ?? name);
  const displayName = meta?.name ?? name ?? fileId;
  const displaySize = meta?.size ?? size ?? null;
  const sizeLabel = displaySize !== null ? formatBytes(displaySize) : "";
  const mimeLabel = meta?.mime ?? mime ?? "";
  const showMime = Boolean(mimeLabel && mimeLabel !== "application/octet-stream");
  const canAccess = Boolean(botId && !live && meta && meta.fileRelay && meta.online);
  const canPreview = canAccess && PREVIEWABLE_KINDS.has(kind);
  const streamHref = botId ? fileStreamUrl(botId, fileId) : "";
  const downloadHref = botId ? fileDownloadUrl(botId, fileId) : "";
  const previewHref = botId ? filePreviewUrl(botId, fileId) : "";

  const closePreview = () => {
    setExpanded(false);
    setMediaError(false);
    previewBtnRef.current?.focus();
  };

  return (
    <section
      className="replyMedia replyFile replyWide"
      aria-labelledby={titleId}
      data-kind={kind}
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded) {
          event.stopPropagation();
          closePreview();
        }
      }}
    >
      <div className="replyMediaHead">
        <div className={`replyMediaIcon replyMediaIcon-${kind}`} aria-hidden="true">
          <Icon name={KIND_ICONS[kind]} size={18} />
        </div>
        <div className="replyMediaMeta">
          <div className="replyMediaTitle" id={titleId}>
            {displayName}
          </div>
          <div className="replyMediaSub">
            <span className="replyMediaKindBadge">{KIND_LABELS[kind]}</span>
            {sizeLabel ? <span>{sizeLabel}</span> : null}
            {showMime ? <span className="replyMediaMime">{mimeLabel}</span> : null}
            {meta ? <StatusPill online={meta.online} /> : null}
          </div>
        </div>
      </div>

      {caption ? <p className="replyMediaCaption">{caption}</p> : null}

      {state.status === "loading" ? (
        <p className="replyMediaNote" role="status">
          Checking file…
        </p>
      ) : state.status === "no_host" ? (
        <p className="replyMediaNote" role="status">
          Open in a live chat to preview or download.
        </p>
      ) : state.status === "streaming" ? (
        <p className="replyMediaNote" role="status">
          Preparing file…
        </p>
      ) : state.status === "not_found" ? (
        <p className="replyMediaNote replyMediaNoteError" role="status">
          This file is no longer available.
        </p>
      ) : state.status === "error" ? (
        <div className="replyMediaBanner" role="status">
          <span>Couldn't check this file.</span>
          <button type="button" className="replyChip" onClick={retry}>
            Try again
          </button>
        </div>
      ) : meta && !meta.fileRelay ? (
        <p className="replyMediaNote replyMediaNoteWarn" role="status">
          Update desktop app to access this file
        </p>
      ) : meta && !meta.online ? (
        <p className="replyMediaNote replyMediaNoteWarn" role="status">
          Computer offline — come back when online
        </p>
      ) : null}

      {canAccess ? (
        <div className="replyMediaActions">
          {canPreview ? (
            <button
              ref={previewBtnRef}
              type="button"
              className="replyMediaBtn replyMediaBtnPrimary"
              aria-expanded={expanded}
              onClick={() => {
                setMediaError(false);
                setExpanded((value) => !value);
              }}
            >
              {expanded ? (
                <>
                  <Icon name="x" size={14} />
                  <span>Close preview</span>
                </>
              ) : (
                <>
                  <Icon name={kind === "audio" || kind === "video" ? "play" : "file"} size={14} />
                  <span>{kind === "audio" ? "Play" : "Preview"}</span>
                </>
              )}
            </button>
          ) : null}
          {kind === "pdf" ? (
            <a
              className="replyMediaBtn replyMediaBtnGhost"
              href={streamHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Icon name="external" size={14} />
              <span>Open</span>
            </a>
          ) : null}
          <a
            className="replyMediaBtn replyMediaBtnGhost"
            href={downloadHref}
            download={displayName}
          >
            <Icon name="download" size={15} />
            <span>Download</span>
          </a>
        </div>
      ) : null}

      {expanded && canPreview && botId ? (
        <div className="replyMediaPreview">
          <div className="replyMediaPreviewBar">
            <span>{kind === "html" ? "Sandboxed preview" : `${KIND_LABELS[kind]} preview`}</span>
            <button
              type="button"
              className="replyChip"
              aria-label={`Close preview of ${displayName}`}
              onClick={closePreview}
            >
              Close
            </button>
          </div>

          {kind === "audio" ? (
            <ReplyAudio
              fileId={fileId}
              title={displayName}
              {...(meta ? { prefetchedMeta: meta } : {})}
              embedded
            />
          ) : kind === "video" ? (
            mediaError ? (
              <p className="replyMediaNote replyMediaNoteError" role="status">
                Couldn't play this video. Download it instead.
              </p>
            ) : (
              <video
                className="replyMediaVideo"
                src={streamHref}
                controls
                preload="metadata"
                aria-label={displayName}
                onError={() => setMediaError(true)}
              />
            )
          ) : kind === "image" ? (
            mediaError ? (
              <p className="replyMediaNote replyMediaNoteError" role="status">
                Couldn't load this image. Download it instead.
              </p>
            ) : (
              <img
                className="replyMediaImage"
                src={streamHref}
                alt={displayName}
                loading="lazy"
                onError={() => setMediaError(true)}
              />
            )
          ) : kind === "html" ? (
            <div className="replyMediaFrameWrap">
              <p className="replyMediaSandboxHint">
                Runs in a sandbox. Don't type passwords or keys into it.
              </p>
              <iframe
                className="replyMediaFrame"
                title={displayName}
                // Never add allow-same-origin: untrusted HTML must stay opaque-origin.
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                src={previewHref}
              />
            </div>
          ) : kind === "pdf" ? (
            <div className="replyMediaFrameWrap">
              <p className="replyMediaSandboxHint">
                If the preview is blank in this browser, tap Open or Download.
              </p>
              <iframe
                className="replyMediaFrame replyMediaPdf"
                title={displayName}
                src={streamHref}
              />
            </div>
          ) : (
            <MarkdownTextPreview
              botId={botId}
              fileId={fileId}
              kind={kind === "markdown" ? "markdown" : "text"}
              sizeHint={displaySize}
              downloadHref={downloadHref}
              displayName={displayName}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
