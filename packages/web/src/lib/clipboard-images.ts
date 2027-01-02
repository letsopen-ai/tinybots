/**
 * Extracts image files from a paste event's clipboard data.
 *
 * Browsers expose clipboard images in different ways: Chrome/Safari populate
 * both `items` and `files`, some WebViews only fill `items`, and a few only
 * fill `files`. Items may also have empty names (or a generic `blob` name),
 * so unnamed images get a stable `pasted-image-N.<ext>` fallback name.
 *
 * `files` is the primary ordered list when it has images; matching `items`
 * entries contribute their MIME hint, and any image only readable through
 * `getAsFile()` is appended so it is not lost. This avoids both duplicate
 * attachments and silently dropping images when one API is partial.
 *
 * Nothing here validates size/type; the caller passes the result to the
 * normal attachment picker flow so unsupported or oversized images get the
 * same visible error as picked files.
 */

export interface ClipboardImageItem {
  readonly kind?: string;
  readonly type?: string;
  getAsFile?: () => File | null;
}

export interface ClipboardImageData {
  readonly files?: ArrayLike<File> | null;
  readonly items?: ArrayLike<ClipboardImageItem> | null;
}

const OCTET_STREAM = "application/octet-stream";

/** Image extensions a clipboard file may carry, including types the server rejects. */
const IMAGE_MIME_BY_EXTENSION = new Map<string, string>([
  ["png", "image/png"],
  ["apng", "image/apng"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["jpe", "image/jpeg"],
  ["jfif", "image/jpeg"],
  ["pjpeg", "image/jpeg"],
  ["pjp", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["bmp", "image/bmp"],
  ["dib", "image/bmp"],
  ["tif", "image/tiff"],
  ["tiff", "image/tiff"],
  ["svg", "image/svg+xml"],
  ["svgz", "image/svg+xml"],
  ["avif", "image/avif"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
  ["ico", "image/x-icon"],
  ["cur", "image/x-icon"],
  ["jxl", "image/jxl"],
  ["psd", "image/vnd.adobe.photoshop"],
]);

const EXTENSION_BY_IMAGE_MIME = new Map<string, string>([
  ["image/png", "png"],
  ["image/apng", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/bmp", "bmp"],
  ["image/x-ms-bmp", "bmp"],
  ["image/tiff", "tiff"],
  ["image/svg+xml", "svg"],
  ["image/avif", "avif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
  ["image/jxl", "jxl"],
  ["image/vnd.adobe.photoshop", "psd"],
]);

function normalizedMime(type: string | null | undefined): string {
  const value = (type ?? "").trim().toLowerCase().split(";", 1)[0]!.trim();
  return value === "image/jpg" ? "image/jpeg" : value;
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 && index < name.length - 1 ? name.slice(index + 1).toLowerCase() : "";
}

function imageMimeFromName(name: string): string | undefined {
  return IMAGE_MIME_BY_EXTENSION.get(extensionOf(name));
}

function listFrom<T>(list: ArrayLike<T> | null | undefined): T[] {
  const values: T[] = [];
  if (!list) return values;
  let length = 0;
  try {
    length = typeof list.length === "number" ? list.length : 0;
  } catch {
    return values;
  }
  for (let index = 0; index < length; index += 1) {
    try {
      const value = list[index];
      if (value != null) values.push(value);
    } catch {
      // A hostile or detached clipboard item list should not break pasting.
    }
  }
  return values;
}

function isImageCandidate(file: File, hintType: string): boolean {
  const declared = normalizedMime(file.type);
  if (declared && declared !== OCTET_STREAM) return declared.startsWith("image/");
  const hinted = normalizedMime(hintType);
  if (hinted && hinted !== OCTET_STREAM) return hinted.startsWith("image/");
  return imageMimeFromName(file.name ?? "") !== undefined;
}

function effectiveImageMime(file: File, hintType: string): string {
  const declared = normalizedMime(file.type);
  if (declared && declared !== OCTET_STREAM) return declared;
  const hinted = normalizedMime(hintType);
  if (hinted && hinted !== OCTET_STREAM) return hinted;
  return imageMimeFromName(file.name ?? "") ?? declared;
}

function fallbackExtension(mime: string): string {
  const known = EXTENSION_BY_IMAGE_MIME.get(mime);
  if (known) return known;
  const subtype = mime
    .slice("image/".length)
    .split("+", 1)[0]!
    .replace(/^(?:x-|vnd\.)/, "")
    .replace(/[^a-z0-9]/g, "");
  return subtype || "png";
}

function fingerprint(file: File, hintType: string): string {
  return [file.name ?? "", effectiveImageMime(file, hintType), file.size].join("\u0000");
}

interface ClipboardFileEntry {
  file: File;
  hintType: string;
}

/**
 * Returns the clipboard's image files, in clipboard order, ready to pass to
 * `attachFiles`. Non-image files and plain-text items are ignored. An image
 * exposed through both `items` and `files` is included only once.
 */
export function clipboardImageFiles(
  clipboardData: ClipboardImageData | null | undefined,
): File[] {
  if (!clipboardData) return [];

  const itemEntries: ClipboardFileEntry[] = [];
  for (const item of listFrom(clipboardData.items)) {
    if (!item || item.kind !== "file") continue;
    let file: File | null = null;
    try {
      file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
    } catch {
      file = null;
    }
    if (!file) continue;
    const hintType = typeof item.type === "string" ? item.type : "";
    if (isImageCandidate(file, hintType)) itemEntries.push({ file, hintType });
  }

  const fileEntries: ClipboardFileEntry[] = [];
  for (const file of listFrom(clipboardData.files)) {
    if (!file || !isImageCandidate(file, "")) continue;
    fileEntries.push({ file, hintType: "" });
  }

  let selected: ClipboardFileEntry[];
  if (fileEntries.length === 0) {
    selected = itemEntries;
  } else {
    const usedItems = new Set<number>();
    const matchedItemForFile = new Map<number, ClipboardFileEntry>();
    // Prefer exact object identity first so a readable second image cannot be
    // consumed as the "duplicate" of an unreadable first image with the same
    // metadata.
    fileEntries.forEach((entry, fileIndex) => {
      const itemIndex = itemEntries.findIndex(
        (candidate, index) => !usedItems.has(index) && candidate.file === entry.file,
      );
      if (itemIndex === -1) return;
      usedItems.add(itemIndex);
      matchedItemForFile.set(fileIndex, itemEntries[itemIndex]!);
    });
    fileEntries.forEach((entry, fileIndex) => {
      if (matchedItemForFile.has(fileIndex)) return;
      const key = fingerprint(entry.file, entry.hintType);
      const itemIndex = itemEntries.findIndex(
        (candidate, index) =>
          !usedItems.has(index) && fingerprint(candidate.file, candidate.hintType) === key,
      );
      if (itemIndex === -1) return;
      usedItems.add(itemIndex);
      matchedItemForFile.set(fileIndex, itemEntries[itemIndex]!);
    });
    selected = fileEntries.map((entry, fileIndex) => {
      const matched = matchedItemForFile.get(fileIndex);
      if (!matched) return entry;
      return {
        file: entry.file,
        hintType: matched.hintType || matched.file.type || entry.hintType,
      };
    });
    // An image only readable through getAsFile() is still attached.
    itemEntries.forEach((entry, index) => {
      if (!usedItems.has(index)) selected.push(entry);
    });
  }

  const results: File[] = [];
  let fallbackIndex = 0;
  for (const { file, hintType } of selected) {
    const effectiveType = effectiveImageMime(file, hintType);
    const rawName = typeof file.name === "string" ? file.name : "";
    const hasName = rawName.trim().length > 0;
    const name = hasName ? rawName : `pasted-image-${++fallbackIndex}.${fallbackExtension(effectiveType)}`;
    const needsType = Boolean(effectiveType) && normalizedMime(file.type) !== effectiveType;
    if (hasName && !needsType) {
      results.push(file);
      continue;
    }
    try {
      results.push(
        new File([file], name, {
          type: effectiveType || file.type || "",
          lastModified: typeof file.lastModified === "number" ? file.lastModified : Date.now(),
        }),
      );
    } catch {
      // If a browser refuses to rebuild the File, keep the original rather than
      // dropping the paste; attachFiles still trims names and infers MIME.
      results.push(file);
    }
  }
  return results;
}
