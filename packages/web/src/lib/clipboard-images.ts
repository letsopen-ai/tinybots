/**
 * Extracts image files from a paste event's clipboard data.
 *
 * Browsers expose clipboard images in different ways: Chrome/Safari populate
 * both `items` and `files`, some WebViews only fill `items`, and a few only
 * fill `files`. Items may also have empty names (or a generic `blob` name),
 * so unnamed images get a stable `pasted-image-N.<ext>` fallback name.
 *
 * `files` and `items` can each be partial: one API may omit images the other
 * still has, or a file item's getAsFile() may return null. The merger below
 * only treats matching metadata as the same image when the item list is
 * complete; when one list covers the other it keeps that list's clipboard
 * order, and otherwise appends unmatched images so nothing is silently lost.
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

function couldBeImageHint(hintType: string): boolean {
  const hinted = normalizedMime(hintType);
  return !hinted || hinted === OCTET_STREAM || hinted.startsWith("image/");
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

interface EntryMatches {
  /** target index -> matching source entry. */
  matched: Map<number, ClipboardFileEntry>;
  /** Source indexes consumed by a match. */
  usedSource: Set<number>;
}

/**
 * Pairs target entries with distinct source entries. Object identity is always
 * safe and wins first; metadata fingerprints are only used when the caller
 * knows both lists are complete representations of the clipboard images.
 */
function matchClipboardEntries(
  target: readonly ClipboardFileEntry[],
  source: readonly ClipboardFileEntry[],
  allowFingerprint: boolean,
): EntryMatches {
  const matched = new Map<number, ClipboardFileEntry>();
  const usedSource = new Set<number>();
  target.forEach((entry, targetIndex) => {
    const sourceIndex = source.findIndex(
      (candidate, index) => !usedSource.has(index) && candidate.file === entry.file,
    );
    if (sourceIndex === -1) return;
    usedSource.add(sourceIndex);
    matched.set(targetIndex, source[sourceIndex]!);
  });
  if (allowFingerprint) {
    target.forEach((entry, targetIndex) => {
      if (matched.has(targetIndex)) return;
      const key = fingerprint(entry.file, entry.hintType);
      const sourceIndex = source.findIndex(
        (candidate, index) =>
          !usedSource.has(index) && fingerprint(candidate.file, candidate.hintType) === key,
      );
      if (sourceIndex === -1) return;
      usedSource.add(sourceIndex);
      matched.set(targetIndex, source[sourceIndex]!);
    });
  }
  return { matched, usedSource };
}

function withMatchedHint(
  entry: ClipboardFileEntry,
  matched: ClipboardFileEntry | undefined,
): ClipboardFileEntry {
  if (!matched) return entry;
  return {
    file: entry.file,
    hintType: matched.hintType || matched.file.type || entry.hintType,
  };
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
  let unreadableImageItems = 0;
  for (const item of listFrom(clipboardData.items)) {
    if (!item || item.kind !== "file") continue;
    const hintType = typeof item.type === "string" ? item.type : "";
    let file: File | null = null;
    try {
      file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
    } catch {
      file = null;
    }
    if (!file) {
      if (couldBeImageHint(hintType)) unreadableImageItems += 1;
      continue;
    }
    if (isImageCandidate(file, hintType)) itemEntries.push({ file, hintType });
  }
  const itemsPartial = unreadableImageItems > 0;

  const fileEntries: ClipboardFileEntry[] = [];
  for (const file of listFrom(clipboardData.files)) {
    if (!file || !isImageCandidate(file, "")) continue;
    fileEntries.push({ file, hintType: "" });
  }

  let selected: ClipboardFileEntry[];
  if (fileEntries.length === 0) {
    selected = itemEntries;
  } else if (itemEntries.length === 0) {
    selected = fileEntries;
  } else if (itemsPartial) {
    // An unreadable item position means we cannot tell whether a
    // metadata-matching entry is the same image or a different one. Only
    // object identity dedupes; files keep their order and unmatched item
    // images are appended rather than dropped.
    const filesWithHints = matchClipboardEntries(fileEntries, itemEntries, false);
    selected = fileEntries.map((entry, index) =>
      withMatchedHint(entry, filesWithHints.matched.get(index)),
    );
    itemEntries.forEach((entry, index) => {
      if (!filesWithHints.usedSource.has(index)) selected.push(entry);
    });
  } else {
    const filesWithHints = matchClipboardEntries(fileEntries, itemEntries, true);
    const itemsCoverFiles =
      itemEntries.length >= fileEntries.length && filesWithHints.matched.size === fileEntries.length;
    if (itemsCoverFiles) {
      // The complete item list covers every listed file: keep its order.
      selected = itemEntries;
    } else if (
      fileEntries.length >= itemEntries.length &&
      filesWithHints.usedSource.size === itemEntries.length
    ) {
      // Files cover every readable item: keep file order, borrowing item hints.
      selected = fileEntries.map((entry, index) =>
        withMatchedHint(entry, filesWithHints.matched.get(index)),
      );
    } else {
      // Partial lists with entries on both sides: union, files first.
      selected = fileEntries.map((entry, index) =>
        withMatchedHint(entry, filesWithHints.matched.get(index)),
      );
      itemEntries.forEach((entry, index) => {
        if (!filesWithHints.usedSource.has(index)) selected.push(entry);
      });
    }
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
