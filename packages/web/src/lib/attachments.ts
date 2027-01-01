import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_NAME_CHARS,
  OWNER_IMAGE_MIME_TYPES,
  OWNER_VIDEO_MIME_TYPES,
  type ApiAttachment,
  type ApiAttachmentKind,
} from "@tinybots/protocol";

export type PendingAttachmentStatus = "uploading" | "uploaded" | "error";

export interface PendingAttachment {
  localId: string;
  name: string;
  mimeType: string;
  size: number;
  kind: ApiAttachmentKind;
  /** Object URL for a just-picked image before it is sent or uploaded. */
  previewUrl?: string;
  status: PendingAttachmentStatus;
  /** Metadata returned by the authenticated upload endpoint. */
  attachment?: ApiAttachment;
  error?: string;
}

const DANGEROUS_EXTENSIONS = new Set([
  "html", "htm", "xhtml", "xht", "svg", "xml", "xsl", "js", "mjs", "cjs", "jsx",
  "wasm", "exe", "dll", "bat", "cmd", "msi", "jar", "apk", "app", "sh", "bash",
  "zsh", "ps1", "vbs", "php", "pl", "py", "rb", "lua",
]);
const DANGEROUS_MIMES = new Set([
  "text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml",
  "text/javascript", "application/javascript", "application/x-javascript",
  "application/wasm", "application/x-msdownload", "application/x-executable",
  "application/x-sh", "application/x-shellscript", "application/java-archive",
]);
const IMAGE_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const VIDEO_EXT_MIME: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  "3gp": "video/3gpp",
};
const KNOWN_VIDEO_EXTENSIONS = new Set([
  "mp4", "m4v", "mov", "webm", "3gp", "3g2",
  "mkv", "avi", "wmv", "flv", "mpg", "mpeg", "ogv",
]);

export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const VIDEO_ACCEPT =
  "video/mp4,video/quicktime,video/webm,video/x-m4v,video/3gpp,.mov,.mp4,.m4v,.webm,.3gp";
export const FILE_ACCEPT =
  ".txt,.md,.markdown,.csv,.json,.jsonl,.yaml,.yml,.toml,.log,.pdf,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,text/plain,text/markdown,text/csv,application/json,application/pdf";

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 && index < name.length - 1 ? name.slice(index + 1).toLowerCase() : "";
}

function normalizedMime(type: string): string {
  const value = type.trim().toLowerCase().split(";", 1)[0]!.trim();
  return value === "image/jpg" ? "image/jpeg" : value;
}

export function inferredMimeForFile(file: Pick<File, "name" | "type">): string {
  const type = normalizedMime(file.type);
  if (type) return type;
  const ext = extensionOf(file.name);
  return IMAGE_EXT_MIME[ext] ?? VIDEO_EXT_MIME[ext] ?? "application/octet-stream";
}

export function attachmentKindForFile(file: Pick<File, "name" | "type">): ApiAttachmentKind {
  const mime = inferredMimeForFile(file);
  if ((OWNER_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return "image";
  if (mime.startsWith("video/") || KNOWN_VIDEO_EXTENSIONS.has(extensionOf(file.name))) {
    return "video";
  }
  return "file";
}

export function attachmentProblem(
  file: Pick<File, "name" | "type" | "size">,
  existing: { count: number; bytes: number },
): string | null {
  const name = file.name.trim() || "attachment";
  if (name.length > MAX_ATTACHMENT_NAME_CHARS) {
    return `File names can have at most ${MAX_ATTACHMENT_NAME_CHARS} characters.`;
  }
  if (existing.count >= MAX_ATTACHMENTS_PER_MESSAGE) {
    return `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files to one message.`;
  }
  if (file.size <= 0) return `"${name}" is empty.`;
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return `"${name}" is larger than ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB.`;
  }
  if (existing.bytes + file.size > MAX_ATTACHMENTS_TOTAL_BYTES) {
    return `Attachments for one message cannot exceed ${Math.round(MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))} MiB in total.`;
  }
  const mime = inferredMimeForFile(file);
  const ext = extensionOf(name);
  if (DANGEROUS_MIMES.has(mime) || (ext && DANGEROUS_EXTENSIONS.has(ext))) {
    return "HTML, SVG, scripts and executables are not accepted as attachments.";
  }
  if (
    mime.startsWith("image/") &&
    !(OWNER_IMAGE_MIME_TYPES as readonly string[]).includes(mime)
  ) {
    return "Only PNG, JPEG, WebP and GIF images are accepted.";
  }
  if (
    (mime.startsWith("video/") || KNOWN_VIDEO_EXTENSIONS.has(ext)) &&
    !(OWNER_VIDEO_MIME_TYPES as readonly string[]).includes(mime)
  ) {
    return "Only MP4, MOV, WebM, M4V and 3GP videos are accepted.";
  }
  return null;
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

export function attachmentUrl(botId: string, attachmentId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  let bytes: Uint8Array;
  if (typeof blob.arrayBuffer === "function") {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else {
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("Could not read file."));
      reader.readAsArrayBuffer(blob);
    });
    bytes = new Uint8Array(buffer);
  }
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function hasReadyAttachments(
  attachments: readonly PendingAttachment[] | undefined,
): boolean {
  const list = attachments ?? [];
  return list.length > 0 && list.every((item) => item.status === "uploaded" && item.attachment);
}
