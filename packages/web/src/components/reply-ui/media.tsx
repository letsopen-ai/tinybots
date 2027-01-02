import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SharedFileKind } from "@tinybots/protocol";
import { Icon, type IconName } from "@/components/Icon";
import { Markdown } from "@/components/Markdown";
import { ResourceFullscreenOverlay } from "@/components/ResourceFullscreenOverlay";
import { ReplyActionContext } from "./context";
import type { ReplyProps } from "./text";

/** Guard against freezing the tab on huge Markdown/text previews. */
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
/** Matches `MAX_FILE_PREVIEW_BYTES` in `packages/cloud/src/file-relay.ts`. */
export const MAX_HTML_PREVIEW_BYTES = 4 * 1024 * 1024;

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

function stripMimeParams(raw: string | undefined): string {
  return (raw ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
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
  const cleanMime = stripMimeParams(mime);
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

async function fetchSharedFileMeta(
  botId: string,
  fileId: string,
  signal: AbortSignal,
): Promise<Exclude<MetaState, { status: "idle" | "no_host" | "streaming" | "loading" }>> {
  const response = await fetch(`${fileStreamUrl(botId, fileId)}/meta`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (response.status === 404 || response.status === 403) {
    return { status: "not_found" };
  }
  if (!response.ok) {
    return { status: "error" };
  }
  const data: unknown = await response.json();
  if (!isValidMetaResponse(data)) {
    return { status: "error" };
  }
  return { status: "ready", meta: data };
}

function useSharedFileMeta(
  botId: string | undefined,
  fileId: string,
  live: boolean,
  skip = false,
): { state: MetaState; setState: (next: MetaState) => void; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MetaState>(() =>
    skip
      ? { status: "idle" }
      : live
        ? { status: "streaming" }
        : botId
          ? { status: "loading" }
          : { status: "no_host" },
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
    fetchSharedFileMeta(botId, fileId, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setState(next);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setState({ status: "error" });
      });
    return () => controller.abort();
  }, [botId, fileId, live, skip, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, setState, retry };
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

export function ReplyAudio(props: ReplyAudioInnerProps) {
  const context = useContext(ReplyActionContext);
  const key = `${context?.botId ?? ""}:${props.fileId}`;
  return <ReplyAudioInner key={key} {...props} />;
}

function ReplyAudioInner({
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
  const canPlay = Boolean(botId && !live && meta && meta.online && meta.fileRelay);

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
      ) : meta && !meta.online ? (
        // Check offline before fileRelay: an offline machine reports { online: false, fileRelay: false }.
        <div className="replyMediaBanner replyMediaNoteWarn" role="status">
          <span>Computer offline — come back when online</span>
          {!embedded ? (
            <button type="button" className="replyChip" onClick={retry}>
              Check again
            </button>
          ) : null}
        </div>
      ) : meta && !meta.fileRelay ? (
        <div className="replyMediaBanner replyMediaNoteWarn" role="status">
          <span>Update desktop app to play this file</span>
          {!embedded ? (
            <button type="button" className="replyChip" onClick={retry}>
              Check again
            </button>
          ) : null}
        </div>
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

const FULLSCREEN_KINDS: ReadonlySet<SharedFileKind> = new Set([
  "markdown",
  "text",
  "image",
  "video",
  "html",
]);

function moveVideoHost(target: HTMLElement, host: HTMLElement) {
  if (host.parentNode === target) return;
  const video = host.querySelector("video");
  const wasPlaying = Boolean(video && !video.paused && !video.ended);
  const moveBefore = (
    target as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }
  ).moveBefore;
  if (typeof moveBefore === "function" && host.isConnected) {
    try {
      moveBefore.call(target, host, null);
      return;
    } catch {
      // Fall back to appendChild when moveBefore cannot cross container boundaries.
    }
  }
  target.appendChild(host);
  if (wasPlaying && video && video.paused) {
    void video.play().catch(() => undefined);
  }
}

function useSharedFileText(
  botId: string | undefined,
  fileId: string,
  enabled: boolean,
  sizeHint: number | null,
): PreviewTextState {
  const [textState, setTextState] = useState<PreviewTextState>({ status: "idle" });
  const sizeHintRef = useRef(sizeHint);
  sizeHintRef.current = sizeHint;

  useEffect(() => {
    if (!enabled || !botId) {
      setTextState((prev) => (prev.status === "idle" ? prev : { status: "idle" }));
      return;
    }
    if (sizeHintRef.current !== null && sizeHintRef.current > MAX_TEXT_PREVIEW_BYTES) {
      setTextState((prev) => (prev.status === "too_large" ? prev : { status: "too_large" }));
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
        if (controller.signal.aborted) return;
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
          if (controller.signal.aborted) return;
          setTextState({ status: "too_large" });
          return;
        }
        const text = await response.text();
        if (controller.signal.aborted) return;
        if (new TextEncoder().encode(text).byteLength > MAX_TEXT_PREVIEW_BYTES) {
          setTextState({ status: "too_large" });
          return;
        }
        setTextState({ status: "ready", text });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setTextState({ status: "error" });
      });
    return () => controller.abort();
  }, [botId, fileId, enabled]);

  if (enabled && sizeHint !== null && sizeHint > MAX_TEXT_PREVIEW_BYTES) {
    return { status: "too_large" };
  }
  return textState;
}

function MarkdownTextView({
  textState,
  kind,
  downloadHref,
  displayName,
  fullscreen = false,
}: {
  textState: PreviewTextState;
  kind: "markdown" | "text";
  downloadHref: string;
  displayName: string;
  fullscreen?: boolean;
}) {
  if (textState.status === "idle" || textState.status === "loading") {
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

  if (fullscreen) {
    return kind === "markdown" ? (
      <div className="resourceFullscreenDoc resourceFullscreenMarkdown">
        <Markdown text={textState.text} tablePreview={false} />
      </div>
    ) : (
      <pre className="resourceFullscreenDoc resourceFullscreenText">{textState.text}</pre>
    );
  }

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

export function ReplyFile(props: ReplyProps<"File">) {
  const context = useContext(ReplyActionContext);
  const key = `${context?.botId ?? ""}:${props.fileId}`;
  return <ReplyFileInner key={key} {...props} />;
}

function ReplyFileInner({ fileId, name, caption, kind: propKind, size, mime }: ReplyProps<"File">) {
  const context = useContext(ReplyActionContext);
  const botId = context?.botId;
  const live = context?.live === true;
  const { state, setState, retry } = useSharedFileMeta(botId, fileId, live);
  const [expanded, setExpanded] = useState(false);
  const [fullscreenTrigger, setFullscreenTrigger] = useState<HTMLButtonElement | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [overlayVideoSlot, setOverlayVideoSlot] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  const previewBtnRef = useRef<HTMLButtonElement>(null);
  const recheckAbortRef = useRef<AbortController | null>(null);
  const inlineVideoSlotRef = useRef<HTMLDivElement | null>(null);
  const videoHostRef = useRef<HTMLDivElement | null>(null);
  if (!videoHostRef.current && typeof document !== "undefined") {
    const host = document.createElement("div");
    host.className = "resourceFullscreenVideoHost";
    videoHostRef.current = host;
  }

  useEffect(() => () => recheckAbortRef.current?.abort(), []);

  const meta = state.status === "ready" ? state.meta : undefined;
  const kind = inferKind(meta?.kind, propKind, meta?.mime ?? mime, meta?.name ?? name);
  const displayName = meta?.name ?? name ?? fileId;
  const displaySize = meta?.size ?? size ?? null;
  const sizeLabel = displaySize !== null ? formatBytes(displaySize) : "";
  const mimeLabel = stripMimeParams(meta?.mime ?? mime);
  const showMime = Boolean(mimeLabel && mimeLabel !== "application/octet-stream");
  const canAccess = Boolean(botId && !live && meta && meta.online && meta.fileRelay);
  const canPreview = canAccess && PREVIEWABLE_KINDS.has(kind);
  const htmlTooLarge = kind === "html" && displaySize !== null && displaySize > MAX_HTML_PREVIEW_BYTES;
  const textTooLarge =
    (kind === "markdown" || kind === "text") &&
    displaySize !== null &&
    displaySize > MAX_TEXT_PREVIEW_BYTES;
  const fullscreen = fullscreenTrigger !== null;
  const isTextKind = kind === "markdown" || kind === "text";
  const textState = useSharedFileText(
    botId,
    fileId,
    isTextKind && canAccess && (expanded || fullscreen),
    displaySize,
  );
  const textUnavailable =
    isTextKind &&
    (textTooLarge ||
      textState.status === "too_large" ||
      textState.status === "not_found" ||
      textState.status === "error");
  const canFullscreen =
    canPreview &&
    FULLSCREEN_KINDS.has(kind) &&
    !htmlTooLarge &&
    !textUnavailable &&
    !mediaError;

  const streamHref = botId ? fileStreamUrl(botId, fileId) : "";
  const downloadHref = botId ? fileDownloadUrl(botId, fileId) : "";
  const previewHref = botId ? filePreviewUrl(botId, fileId) : "";

  const shouldMountVideo =
    kind === "video" && canAccess && !mediaError && Boolean(botId) && (expanded || fullscreen);

  // Move the single stable video host between the inline slot and the fullscreen
  // overlay slot without unmounting or reloading the <video> element.
  useLayoutEffect(() => {
    const host = videoHostRef.current;
    if (!host || !shouldMountVideo) return;
    if (fullscreen && overlayVideoSlot) {
      moveVideoHost(overlayVideoSlot, host);
      return () => {
        if (inlineVideoSlotRef.current?.isConnected) {
          moveVideoHost(inlineVideoSlotRef.current, host);
        }
      };
    }
    if (!fullscreen && expanded && inlineVideoSlotRef.current) {
      moveVideoHost(inlineVideoSlotRef.current, host);
    }
  }, [shouldMountVideo, fullscreen, expanded, overlayVideoSlot]);

  const closePreview = () => {
    recheckAbortRef.current?.abort();
    setRechecking(false);
    setExpanded(false);
    setMediaError(false);
    previewBtnRef.current?.focus();
  };

  const closeFullscreen = useCallback(() => {
    setFullscreenTrigger(null);
  }, []);

  const recheckAvailability = async (): Promise<SharedFileMetaResponse | null> => {
    if (!botId) return null;
    recheckAbortRef.current?.abort();
    const controller = new AbortController();
    recheckAbortRef.current = controller;
    setRechecking(true);
    try {
      const next = await fetchSharedFileMeta(botId, fileId, controller.signal);
      if (controller.signal.aborted) return null;
      setState(next);
      if (next.status === "ready" && next.meta.online && next.meta.fileRelay) {
        return next.meta;
      }
      return null;
    } catch {
      if (controller.signal.aborted) return null;
      setState({ status: "error" });
      return null;
    } finally {
      if (!controller.signal.aborted) {
        setRechecking(false);
      }
    }
  };

  const togglePreview = async () => {
    if (expanded) {
      closePreview();
      return;
    }
    if (!botId) return;
    setMediaError(false);
    if (kind === "html" && htmlTooLarge) {
      setExpanded(true);
      return;
    }
    // Recheck live availability before mounting an iframe that would hit X-Frame-Options: DENY.
    const fresh = await recheckAvailability();
    if (fresh) {
      setExpanded(true);
    }
  };

  const openFullscreen = async (trigger: HTMLButtonElement) => {
    if (!botId || !canFullscreen) return;
    // When already expanded inline, move immediately so video playback continues seamlessly.
    if (expanded) {
      setFullscreenTrigger(trigger);
      return;
    }
    const fresh = await recheckAvailability();
    if (!fresh) return;
    const freshKind = inferKind(fresh.kind, propKind, fresh.mime, fresh.name);
    if (!FULLSCREEN_KINDS.has(freshKind)) return;
    if (freshKind === "html" && fresh.size > MAX_HTML_PREVIEW_BYTES) return;
    if ((freshKind === "markdown" || freshKind === "text") && fresh.size > MAX_TEXT_PREVIEW_BYTES) {
      return;
    }
    setFullscreenTrigger(trigger);
  };

  return (
    <section
      className="replyMedia replyFile replyWide"
      aria-labelledby={titleId}
      data-kind={kind}
      onKeyDown={(event) => {
        // Closes inline preview when focus is inside the card chrome (never steals Esc from fullscreen overlay).
        if (event.key === "Escape" && expanded && !fullscreen) {
          event.stopPropagation();
          closePreview();
        }
      }}
    >
      <div className="replyMediaHead">
        <div className={`replyMediaIcon replyMediaIcon-${kind}`} aria-hidden="true">
          <Icon name={KIND_ICONS[kind]} size={18} />
        </div>
        <div className="replyMediaTitle" id={titleId}>
          {displayName}
        </div>
        {canAccess ? (
          <div className="replyCardActions">
            {kind === "pdf" ? (
              <a
                className="resourceIconBtn"
                href={streamHref}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Open ${displayName} in new tab`}
                title="Open in new tab"
              >
                <Icon name="external" size={16} />
              </a>
            ) : null}
            <a
              className="resourceIconBtn"
              href={downloadHref}
              download={displayName}
              aria-label={`Download ${displayName}`}
              title="Download"
            >
              <Icon name="download" size={16} />
            </a>
            {canFullscreen ? (
              <button
                type="button"
                className="resourceIconBtn"
                aria-label={`Fullscreen preview: ${displayName}`}
                aria-haspopup="dialog"
                title="Fullscreen preview"
                disabled={rechecking}
                onClick={(event) => void openFullscreen(event.currentTarget)}
              >
                <Icon name="expand" size={16} />
              </button>
            ) : null}
            {canPreview ? (
              <button
                ref={previewBtnRef}
                type="button"
                className={`resourceIconBtn${expanded ? " isExpanded" : ""}`}
                aria-expanded={expanded}
                aria-label={expanded ? `Collapse ${displayName}` : `Expand ${displayName}`}
                title={expanded ? "Collapse preview" : "Expand preview"}
                disabled={rechecking}
                onClick={() => void togglePreview()}
              >
                <Icon name="down" size={16} className="resourceChevron" />
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="replyMediaSub">
          <span className="replyMediaKindBadge">{KIND_LABELS[kind]}</span>
          {sizeLabel ? <span>{sizeLabel}</span> : null}
          {showMime ? <span className="replyMediaMime">{mimeLabel}</span> : null}
          {meta ? <StatusPill online={meta.online} /> : null}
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
      ) : meta && !meta.online ? (
        // Check offline before fileRelay: an offline machine reports { online: false, fileRelay: false }.
        <div className="replyMediaBanner replyMediaNoteWarn" role="status">
          <span>Computer offline — come back when online</span>
          <button type="button" className="replyChip" onClick={retry}>
            Check again
          </button>
        </div>
      ) : meta && !meta.fileRelay ? (
        <div className="replyMediaBanner replyMediaNoteWarn" role="status">
          <span>Update desktop app to access this file</span>
          <button type="button" className="replyChip" onClick={retry}>
            Check again
          </button>
        </div>
      ) : null}

      {expanded && canPreview && botId ? (
        <div className="replyMediaPreview">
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
              <div ref={inlineVideoSlotRef} className="replyMediaVideoSlot" />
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
            htmlTooLarge ? (
              <div className="replyMediaBanner" role="status">
                <span>This HTML file is too large to preview here. Download it to view.</span>
                <a className="replyMediaBtn" href={downloadHref} download={displayName}>
                  <Icon name="download" size={15} />
                  <span>Download</span>
                </a>
              </div>
            ) : (
              <div className="replyMediaFrameWrap">
                <p className="replyMediaSandboxHint">
                  Runs in a sandbox. Don't type passwords or keys into it. If the preview looks blank, download it.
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
            )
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
            <MarkdownTextView
              textState={textState}
              kind={kind === "markdown" ? "markdown" : "text"}
              downloadHref={downloadHref}
              displayName={displayName}
            />
          )}
        </div>
      ) : null}

      {shouldMountVideo && videoHostRef.current
        ? createPortal(
            <video
              className="replyMediaVideo"
              src={streamHref}
              controls
              preload="metadata"
              aria-label={displayName}
              onError={() => setMediaError(true)}
            />,
            videoHostRef.current,
          )
        : null}

      {fullscreen && canAccess && botId ? (
        <ResourceFullscreenOverlay
          title={displayName}
          fallbackTitle={KIND_LABELS[kind]}
          variant={
            kind === "image"
              ? "image"
              : kind === "video"
                ? "video"
                : kind === "html"
                  ? "frame"
                  : "document"
          }
          closeOnBackdropClick={kind === "image"}
          bodyTabIndex={isTextKind ? 0 : undefined}
          returnFocus={fullscreenTrigger}
          onClose={closeFullscreen}
        >
          {kind === "image" ? (
            mediaError ? (
              <p className="replyMediaNote replyMediaNoteError" role="status">
                Couldn't load this image. Download it instead.
              </p>
            ) : (
              <img
                className="resourceFullscreenImage"
                src={streamHref}
                alt={displayName}
                onError={() => setMediaError(true)}
              />
            )
          ) : kind === "video" ? (
            mediaError ? (
              <p className="replyMediaNote replyMediaNoteError" role="status">
                Couldn't play this video. Download it instead.
              </p>
            ) : (
              <div ref={setOverlayVideoSlot} className="resourceFullscreenVideoSlot" />
            )
          ) : kind === "html" ? (
            <div className="replyMediaFrameWrap">
              <p className="replyMediaSandboxHint">
                Runs in a sandbox. Don't type passwords or keys into it. If the preview looks blank, download it.
              </p>
              <iframe
                className="replyMediaFrame"
                title={displayName}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                src={previewHref}
              />
            </div>
          ) : (
            <MarkdownTextView
              textState={textState}
              kind={kind === "markdown" ? "markdown" : "text"}
              downloadHref={downloadHref}
              displayName={displayName}
              fullscreen
            />
          )}
        </ResourceFullscreenOverlay>
      ) : null}
    </section>
  );
}
