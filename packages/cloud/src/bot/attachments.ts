import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_NAME_CHARS,
  OWNER_IMAGE_MIME_TYPES,
  OWNER_VIDEO_MIME_TYPES,
  type ApiAttachment,
  type ApiAttachmentKind,
  type OwnerImageMimeType,
} from "@tinybots/protocol";
import { decodeImageBase64 } from "./images";

/** Unclaimed uploads expire after one day; bound and queued attachments do not. */
export const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
/** Text-like files are inlined into the model prompt, bounded per file and total. */
export const MAX_INLINE_TEXT_FILE_BYTES = 32 * 1024;
export const MAX_INLINE_TEXT_TOTAL_BYTES = 64 * 1024;

const ALLOWED_IMAGE_MIMES = new Set<string>(OWNER_IMAGE_MIME_TYPES);
const ALLOWED_VIDEO_MIMES = new Set<string>(OWNER_VIDEO_MIME_TYPES);
const QUICKTIME_LEGACY_ATOMS = new Set(["moov", "wide", "free", "mdat", "skip", "pnot"]);

const DANGEROUS_EXTENSIONS = new Set([
  "html",
  "htm",
  "xhtml",
  "xht",
  "svg",
  "xml",
  "xsl",
  "xslt",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "wasm",
  "exe",
  "dll",
  "com",
  "bat",
  "cmd",
  "msi",
  "scr",
  "pif",
  "cpl",
  "jar",
  "apk",
  "app",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ksh",
  "ps1",
  "psm1",
  "vbs",
  "vbe",
  "wsf",
  "wsh",
  "php",
  "phtml",
  "pl",
  "py",
  "pyc",
  "rb",
  "lua",
  "so",
  "dylib",
  "elf",
  "bin",
]);

const DANGEROUS_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/wasm",
  "application/x-msdownload",
  "application/x-dosexec",
  "application/x-executable",
  "application/x-sh",
  "application/x-shellscript",
  "application/java-archive",
  "application/vnd.android.package-archive",
  "application/x-httpd-php",
]);

const TEXT_MIME_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/css",
  "text/yaml",
  "application/json",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/x-toml",
  "application/sql",
]);

const TEXT_EXTENSIONS = new Set([
  "txt",
  "text",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "yaml",
  "yml",
  "toml",
  "log",
  "ini",
  "cfg",
  "conf",
  "sql",
  "css",
  "ts",
  "tsx",
]);

export function normalizeAttachmentMime(raw: string): string {
  const value = raw.trim().toLowerCase().split(";", 1)[0]!.trim();
  if (value === "image/jpg") return "image/jpeg";
  return value || "application/octet-stream";
}

export function safeAttachmentName(raw: string): string {
  let name = raw
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  name = name.replace(/^\.+/, "").replace(/\.+$/, "").trim();
  if (!name || /^[.\-\s]+$/.test(name)) name = "attachment";
  if (name.length > MAX_ATTACHMENT_NAME_CHARS) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
    name = `${name.slice(0, MAX_ATTACHMENT_NAME_CHARS - ext.length).trim()}${ext}`;
  }
  return name || "attachment";
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 && index < name.length - 1 ? name.slice(index + 1).toLowerCase() : "";
}

export function isDangerousFileType(name: string, mimeType: string): boolean {
  const normalized = normalizeAttachmentMime(mimeType);
  if (DANGEROUS_MIMES.has(normalized)) return true;
  if (normalized.startsWith("image/svg")) return true;
  return DANGEROUS_EXTENSIONS.has(extensionOf(name));
}

function decodeBase64Payload(value: string): { bytes: Uint8Array; declared: string | null } | null {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(value);
  const data = match ? (match[2] ?? "") : value;
  const declared = match && match[1] ? normalizeAttachmentMime(match[1]) : null;
  const compact = data.replace(/\s+/g, "");
  if (!compact) return { bytes: new Uint8Array(), declared };
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return null;
  try {
    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return { bytes, declared };
  } catch {
    return null;
  }
}

function looksDangerousBytes(bytes: Uint8Array): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) return true; // #!
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // MZ
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return true; // ELF
  }
  if (bytes.length >= 4) {
    const magic =
      ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    // Mach-O 32/64, fat Mach-O, and Java class files.
    if (
      magic === 0xfeedface ||
      magic === 0xfeedfacf ||
      magic === 0xcefaedfe ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xcafebabf ||
      magic === 0x00646578
    ) {
      return true;
    }
  }
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  let preview = "";
  const end = Math.min(bytes.length, start + 512);
  for (let index = start; index < end; index += 1) {
    const code = bytes[index]!;
    if (code === 0) continue;
    preview += String.fromCharCode(code);
  }
  const head = preview.trimStart().toLowerCase();
  return /^(?:<\?xml[^>]*>\s*)?(?:<!doctype\s+html|<html\b|<svg\b|<script\b)/.test(head);
}

function looksLikeVideo(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType === "video/webm") {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }
  if (
    mimeType === "video/mp4" ||
    mimeType === "video/x-m4v" ||
    mimeType === "video/quicktime" ||
    mimeType === "video/3gpp"
  ) {
    if (bytes.length < 8) return false;
    const atom = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
    if (atom === "ftyp") return true;
    if (mimeType === "video/quicktime" && QUICKTIME_LEGACY_ATOMS.has(atom)) return true;
  }
  return false;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export interface ValidatedAttachmentUpload {
  name: string;
  mimeType: string;
  kind: ApiAttachmentKind;
  bytes: Uint8Array;
  size: number;
  width?: number;
  height?: number;
}

export type ValidateAttachmentResult =
  | ({ ok: true } & ValidatedAttachmentUpload)
  | { ok: false; error: string; status?: number };

export function validateAttachmentUpload(
  input: {
    name: string;
    mimeType: string;
    kind: string;
    data: string;
  },
  options: { maxBytes?: number } = {},
): ValidateAttachmentResult {
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;
  if (input.kind !== "image" && input.kind !== "file" && input.kind !== "video") {
    return { ok: false, error: "kind must be 'image', 'file' or 'video'." };
  }
  if (typeof input.data !== "string") {
    return { ok: false, error: "The attachment data is missing." };
  }
  const name = safeAttachmentName(typeof input.name === "string" ? input.name : "");
  const mimeType = normalizeAttachmentMime(
    typeof input.mimeType === "string" ? input.mimeType : "",
  );

  if (input.kind === "image") {
    if (mimeType && mimeType !== "application/octet-stream" && !ALLOWED_IMAGE_MIMES.has(mimeType)) {
      return { ok: false, error: "Only PNG, JPEG, WebP and GIF images are accepted." };
    }
    const decoded = decodeImageBase64(input.data, { maxBytes });
    if (!decoded.ok) {
      const tooLarge = decoded.error.toLowerCase().includes("larger than");
      return { ok: false, error: decoded.error, ...(tooLarge ? { status: 413 } : {}) };
    }
    if (
      mimeType &&
      mimeType !== "application/octet-stream" &&
      mimeType !== decoded.mimeType
    ) {
      return { ok: false, error: "The image type does not match its bytes." };
    }
    return {
      ok: true,
      name,
      mimeType: decoded.mimeType,
      kind: "image",
      bytes: decoded.bytes,
      size: decoded.bytes.length,
      width: decoded.width,
      height: decoded.height,
    };
  }

  if (input.kind === "video") {
    if (!ALLOWED_VIDEO_MIMES.has(mimeType)) {
      return { ok: false, error: "Only MP4, MOV, WebM, M4V and 3GP videos are accepted." };
    }
    const decoded = decodeBase64Payload(input.data);
    if (!decoded) return { ok: false, error: "The attachment data is not valid base64." };
    if (decoded.bytes.length === 0) return { ok: false, error: "The attachment is empty." };
    if (decoded.bytes.length > maxBytes) {
      return {
        ok: false,
        error: `The attachment is larger than ${Math.round(maxBytes / 1024)} KiB.`,
        status: 413,
      };
    }
    if (isDangerousFileType(name, mimeType) || looksDangerousBytes(decoded.bytes)) {
      return {
        ok: false,
        error: "HTML, SVG, scripts and executables are not accepted as attachments.",
      };
    }
    if (!looksLikeVideo(decoded.bytes, mimeType)) {
      return { ok: false, error: "The video type does not match its bytes." };
    }
    return {
      ok: true,
      name,
      mimeType,
      kind: "video",
      bytes: decoded.bytes,
      size: decoded.bytes.length,
    };
  }

  const decoded = decodeBase64Payload(input.data);
  if (!decoded) return { ok: false, error: "The attachment data is not valid base64." };
  if (decoded.bytes.length === 0) return { ok: false, error: "The attachment is empty." };
  if (decoded.bytes.length > maxBytes) {
    return {
      ok: false,
      error: `The attachment is larger than ${Math.round(maxBytes / 1024)} KiB.`,
      status: 413,
    };
  }
  const effectiveMime =
    mimeType && mimeType !== "application/octet-stream"
      ? mimeType
      : decoded.declared ?? mimeType;
  if (isDangerousFileType(name, effectiveMime) || looksDangerousBytes(decoded.bytes)) {
    return {
      ok: false,
      error: "HTML, SVG, scripts and executables are not accepted as attachments.",
    };
  }
  return {
    ok: true,
    name,
    mimeType: effectiveMime || "application/octet-stream",
    kind: "file",
    bytes: decoded.bytes,
    size: decoded.bytes.length,
  };
}

export function isAttachmentTextLike(name: string, mimeType: string): boolean {
  const normalized = normalizeAttachmentMime(mimeType);
  if (normalized.startsWith("image/") || normalized.startsWith("audio/") || normalized.startsWith("video/")) {
    return false;
  }
  if (TEXT_MIME_TYPES.has(normalized)) return true;
  return TEXT_EXTENSIONS.has(extensionOf(name));
}

export interface PromptAttachmentInput extends ApiAttachment {
  bytes: Uint8Array;
}

export interface AttachmentPrompt {
  text: string;
  images: Array<{ data: string; mimeType: OwnerImageMimeType }>;
}

/** Build the model-visible attachment context: image inputs and bounded text files. */
export function buildAttachmentPrompt(
  attachments: readonly PromptAttachmentInput[],
  options: { supportsImages: boolean },
): AttachmentPrompt {
  if (attachments.length === 0) return { text: "", images: [] };
  const lines: string[] = [
    "The owner attached these files to this message (metadata plus readable content where possible):",
  ];
  const images: AttachmentPrompt["images"] = [];
  let remainingText = MAX_INLINE_TEXT_TOTAL_BYTES;
  attachments.forEach((attachment, index) => {
    const dims =
      attachment.width && attachment.height
        ? `, ${attachment.width}x${attachment.height}`
        : "";
    lines.push(
      `${index + 1}. ${attachment.kind.toUpperCase()} "${attachment.name}" (id=${attachment.id}, type=${attachment.mimeType}, ${attachment.size} bytes${dims})`,
    );
    if (attachment.kind === "image") {
      if (options.supportsImages && ALLOWED_IMAGE_MIMES.has(attachment.mimeType)) {
        images.push({
          data: bytesToBase64(attachment.bytes),
          mimeType: attachment.mimeType as OwnerImageMimeType,
        });
        lines.push("   The image is included below as image input.");
      } else {
        lines.push(
          "   The selected model cannot view images, so the image bytes were not attached to this prompt.",
        );
      }
      return;
    }
    if (attachment.kind === "video") {
      lines.push("   Video file: its bytes are not included in the prompt.");
      return;
    }
    if (!isAttachmentTextLike(attachment.name, attachment.mimeType)) {
      lines.push("   Binary file: its bytes are not included in the prompt.");
      return;
    }
    if (remainingText <= 0) {
      lines.push(
        `   Text file omitted because the ${MAX_INLINE_TEXT_TOTAL_BYTES / 1024} KiB total inline text limit was reached.`,
      );
      return;
    }
    const budget = Math.min(MAX_INLINE_TEXT_FILE_BYTES, remainingText);
    const truncated = attachment.bytes.length > budget;
    const slice = attachment.bytes.subarray(0, budget);
    const content = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    remainingText -= slice.length;
    lines.push(
      `--- Begin file "${attachment.name}"${truncated ? ` (first ${budget} bytes; file was truncated)` : ""} ---`,
      content,
      `--- End file "${attachment.name}" ---`,
    );
  });
  return { text: lines.join("\n"), images };
}

export function attachmentContentDisposition(name: string, inline: boolean): string {
  const safe = safeAttachmentName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function toApiAttachment(row: {
  id: string;
  name: string;
  mime_type: string;
  kind: string;
  size: number;
  width: number | null;
  height: number | null;
  created_at: number;
}): ApiAttachment {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    size: row.size,
    kind: row.kind === "image" ? "image" : row.kind === "video" ? "video" : "file",
    ...(row.width !== null ? { width: row.width } : {}),
    ...(row.height !== null ? { height: row.height } : {}),
    createdAt: row.created_at,
  };
}
