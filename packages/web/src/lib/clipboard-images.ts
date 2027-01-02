import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "@tinybots/protocol";

/**
 * Extracts image files from a paste event's clipboard data.
 *
 * Browsers expose clipboard images in different ways: Chrome/Safari populate
 * both `items` and `files`, some WebViews only fill `items`, and a few only
 * fill `files`. Items may also have empty names, so unnamed images get a
 * stable `pasted-image-N.<ext>` fallback name.
 *
 * Either list can be partial: one API may omit images the other still has, or
 * a file item's getAsFile() may return null. Reconciliation is completely
 * independent of the composer's current draft/pending attachments and
 * validation rules:
 * 1. Unique `File` wrappers across `files` and readable `items` are grouped by
 *    canonical fingerprint `(name, effective MIME, size)` so the same `File`
 *    object always receives one label.
 * 2. For each fingerprint group that appears on both sides with multiple unique
 *    wrappers, byte comparison is decided all-or-nothing under a fixed global
 *    budget (`MAX_BYTE_COMPARED_FILES` unique wrappers and
 *    `MAX_COMPARISON_BYTES` total bytes) for readable sizes
 *    (`0 < size <= MAX_ATTACHMENT_BYTES`):
 *    - Within budget, every unique wrapper in the group is read once and
 *      labeled by exact byte content (`b:<fpId>:<variant>`), keeping distinct
 *      same-metadata images separate while matching identical wrappers.
 *    - If any wrapper in the group fails to read, the whole group falls back
 *      to a metadata-only equivalence class (`m:<fpId>`) so readable and
 *      unreadable wrappers still pair and merge keeps the readable wrapper.
 *    - Oversized (`size > MAX_ATTACHMENT_BYTES`), empty (`size <= 0`), and
 *      over-budget groups skip byte reads entirely and use the same
 *      metadata-only fallback class (`m:<fpId>`), bounding work for very large
 *      or oversized clipboard lists without creating asymmetric labels or
 *      duplicates.
 * 3. A single order-preserving maximum matching over entry labels aligns both
 *    lists in one pass (handling exact references, fresh wrappers, repeats, and
 *    partial overlaps uniformly), and merge preserves clipboard order around
 *    unreadable item slots.
 * Nothing here validates size/type; the caller passes the result to the normal
 * attachment flow so unsupported or oversized images get the same visible
 * error as picked files.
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

interface MatchedClipboardPair {
  targetIndex: number;
  sourceIndex: number;
  source: ClipboardFileEntry;
}

/**
 * Fixed global byte-comparison budget independent of draft/pending state:
 * at most 24 unique File wrappers total (4x the per-message cap) and at most
 * `MAX_BYTE_COMPARED_FILES * MAX_ATTACHMENT_BYTES` bytes total. Budget is
 * allocated all-or-nothing per shared fingerprint group; groups that exceed it
 * fall back to a metadata-only equivalence class with zero reads.
 */
export const MAX_BYTE_COMPARED_FILES = 4 * MAX_ATTACHMENTS_PER_MESSAGE;
const MAX_COMPARISON_BYTES = MAX_BYTE_COMPARED_FILES * MAX_ATTACHMENT_BYTES;

async function readFileBytes(file: File): Promise<Uint8Array | null> {
  try {
    if (typeof file.arrayBuffer === "function") {
      return new Uint8Array(await file.arrayBuffer());
    }
    if (typeof FileReader !== "undefined") {
      const buffer = await new Promise<ArrayBuffer | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = () =>
          resolve(reader.result instanceof ArrayBuffer ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsArrayBuffer(file);
      });
      return buffer ? new Uint8Array(buffer) : null;
    }
  } catch {
    // An unreadable clipboard file falls back to the metadata-only class.
  }
  return null;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Maximum order-preserving matching by key. `null` keys never match.
 * Matching non-null prefixes and suffixes are peeled in O(n) first (covering
 * identical lists, constant-label lists of any length, and single-gap diffs
 * without quadratic work), and any remaining core uses Hunt-Szymanski / LIS.
 */
function matchByKey<K>(
  targetKeys: readonly (K | null)[],
  sourceKeys: readonly (K | null)[],
): { targetIndex: number; sourceIndex: number }[] {
  const target: { index: number; key: K }[] = [];
  for (let index = 0; index < targetKeys.length; index += 1) {
    const key = targetKeys[index];
    if (key !== null && key !== undefined) target.push({ index, key });
  }
  const source: { index: number; key: K }[] = [];
  for (let index = 0; index < sourceKeys.length; index += 1) {
    const key = sourceKeys[index];
    if (key !== null && key !== undefined) source.push({ index, key });
  }
  if (target.length === 0 || source.length === 0) return [];

  const prefix: { targetIndex: number; sourceIndex: number }[] = [];
  let targetStart = 0;
  let sourceStart = 0;
  let targetEnd = target.length;
  let sourceEnd = source.length;
  while (
    targetStart < targetEnd &&
    sourceStart < sourceEnd &&
    target[targetStart]!.key === source[sourceStart]!.key
  ) {
    prefix.push({
      targetIndex: target[targetStart]!.index,
      sourceIndex: source[sourceStart]!.index,
    });
    targetStart += 1;
    sourceStart += 1;
  }
  const suffix: { targetIndex: number; sourceIndex: number }[] = [];
  while (
    targetStart < targetEnd &&
    sourceStart < sourceEnd &&
    target[targetEnd - 1]!.key === source[sourceEnd - 1]!.key
  ) {
    suffix.push({
      targetIndex: target[targetEnd - 1]!.index,
      sourceIndex: source[sourceEnd - 1]!.index,
    });
    targetEnd -= 1;
    sourceEnd -= 1;
  }
  if (targetStart === targetEnd || sourceStart === sourceEnd) {
    return suffix.length === 0 ? prefix : [...prefix, ...suffix.reverse()];
  }

  const positions = new Map<K, number[]>();
  for (let cursor = sourceStart; cursor < sourceEnd; cursor += 1) {
    const entry = source[cursor]!;
    const list = positions.get(entry.key);
    if (list) list.push(entry.index);
    else positions.set(entry.key, [entry.index]);
  }
  interface MatchNode {
    targetIndex: number;
    sourceIndex: number;
    previous: MatchNode | null;
  }
  const tails: number[] = [];
  const tailNodes: MatchNode[] = [];
  for (let cursor = targetStart; cursor < targetEnd; cursor += 1) {
    const entry = target[cursor]!;
    const matches = positions.get(entry.key);
    if (!matches) continue;
    // Descending source positions keep one target entry from extending itself.
    for (let pos = matches.length - 1; pos >= 0; pos -= 1) {
      const sourceIndex = matches[pos]!;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (tails[middle]! < sourceIndex) low = middle + 1;
        else high = middle;
      }
      const node: MatchNode = {
        targetIndex: entry.index,
        sourceIndex,
        previous: low > 0 ? tailNodes[low - 1]! : null,
      };
      if (low === tails.length) {
        tails.push(sourceIndex);
        tailNodes.push(node);
      } else if (sourceIndex < tails[low]!) {
        tails[low] = sourceIndex;
        tailNodes[low] = node;
      }
    }
  }
  const middlePairs: { targetIndex: number; sourceIndex: number }[] = [];
  let node: MatchNode | null = tailNodes[tails.length - 1] ?? null;
  while (node) {
    middlePairs.push({ targetIndex: node.targetIndex, sourceIndex: node.sourceIndex });
    node = node.previous;
  }
  return [...prefix, ...middlePairs.reverse(), ...suffix.reverse()];
}

type ReadOutcome = "ok" | "failed";

/**
 * Assigns each unique `File` wrapper across both lists a deterministic match
 * label in one pass. Groups appearing on only one side get `null`; shared
 * groups either byte-verify every wrapper together within the global budget or
 * fall back together to `m:<groupId>`.
 */
async function classifyClipboardFiles(
  fileEntries: readonly ClipboardFileEntry[],
  itemEntries: readonly ClipboardFileEntry[],
): Promise<{
  labels: Map<File, string | null>;
  readStatus: Map<File, ReadOutcome>;
}> {
  interface UniqueFileMeta {
    file: File;
    inTarget: boolean;
    inSource: boolean;
    hintType: string;
  }

  const uniqueByFile = new Map<File, UniqueFileMeta>();
  const recordEntry = (entry: ClipboardFileEntry, side: "target" | "source"): void => {
    const hinted = normalizedMime(entry.hintType);
    const usableHint = hinted && hinted !== OCTET_STREAM ? hinted : "";
    let meta = uniqueByFile.get(entry.file);
    if (!meta) {
      meta = {
        file: entry.file,
        inTarget: side === "target",
        inSource: side === "source",
        hintType: usableHint,
      };
      uniqueByFile.set(entry.file, meta);
    } else {
      if (side === "target") meta.inTarget = true;
      else meta.inSource = true;
      if (!meta.hintType && usableHint) meta.hintType = usableHint;
    }
  };
  for (const entry of fileEntries) recordEntry(entry, "target");
  for (const entry of itemEntries) recordEntry(entry, "source");

  interface FingerprintGroup {
    id: number;
    size: number;
    inTarget: boolean;
    inSource: boolean;
    files: File[];
  }

  const groups = new Map<string, FingerprintGroup>();
  for (const meta of uniqueByFile.values()) {
    const fp = fingerprint(meta.file, meta.hintType);
    let group = groups.get(fp);
    if (!group) {
      group = {
        id: groups.size,
        size: meta.file.size,
        inTarget: meta.inTarget,
        inSource: meta.inSource,
        files: [meta.file],
      };
      groups.set(fp, group);
    } else {
      if (meta.inTarget) group.inTarget = true;
      if (meta.inSource) group.inSource = true;
      group.files.push(meta.file);
    }
  }

  const labels = new Map<File, string | null>();
  const readStatus = new Map<File, ReadOutcome>();
  const groupsToRead: FingerprintGroup[] = [];
  let comparedFiles = 0;
  let comparedBytes = 0;

  for (const group of groups.values()) {
    if (!group.inTarget || !group.inSource) {
      for (const file of group.files) labels.set(file, null);
      continue;
    }
    if (group.files.length === 1) {
      labels.set(group.files[0]!, `m:${group.id}`);
      continue;
    }
    const groupFileCount = group.files.length;
    const groupBytes = groupFileCount * group.size;
    const readableSize = group.size > 0 && group.size <= MAX_ATTACHMENT_BYTES;
    if (
      readableSize &&
      comparedFiles + groupFileCount <= MAX_BYTE_COMPARED_FILES &&
      comparedBytes + groupBytes <= MAX_COMPARISON_BYTES
    ) {
      comparedFiles += groupFileCount;
      comparedBytes += groupBytes;
      groupsToRead.push(group);
    } else {
      for (const file of group.files) labels.set(file, `m:${group.id}`);
    }
  }

  await Promise.all(
    groupsToRead.map(async (group) => {
      const buffers = await Promise.all(group.files.map((file) => readFileBytes(file)));
      let anyFailed = false;
      for (let index = 0; index < group.files.length; index += 1) {
        const file = group.files[index]!;
        const bytes = buffers[index] ?? null;
        if (bytes === null) {
          readStatus.set(file, "failed");
          anyFailed = true;
        } else {
          readStatus.set(file, "ok");
        }
      }
      if (anyFailed) {
        for (const file of group.files) labels.set(file, `m:${group.id}`);
        return;
      }
      const variants: Uint8Array[] = [];
      for (let index = 0; index < group.files.length; index += 1) {
        const file = group.files[index]!;
        const bytes = buffers[index]!;
        let variantIndex = -1;
        for (let cursor = 0; cursor < variants.length; cursor += 1) {
          if (bytesEqual(variants[cursor]!, bytes)) {
            variantIndex = cursor;
            break;
          }
        }
        if (variantIndex < 0) {
          variantIndex = variants.length;
          variants.push(bytes);
        }
        labels.set(file, `b:${group.id}:${variantIndex}`);
      }
    }),
  );

  return { labels, readStatus };
}

/**
 * Order-preserving union with each matched pair collapsed once. `sourceSlots`
 * keeps unreadable item positions as null holes; unmatched file entries fill
 * those holes in order so the original clipboard sequence is respected.
 */
function mergeClipboardEntries(
  target: readonly ClipboardFileEntry[],
  sourceSlots: readonly (ClipboardFileEntry | null)[],
  itemSlotForEntry: readonly number[],
  pairs: readonly MatchedClipboardPair[],
  readStatus: ReadonlyMap<File, ReadOutcome>,
): ClipboardFileEntry[] {
  const merged: ClipboardFileEntry[] = [];
  let targetIndex = 0;
  let sourceSlotIndex = 0;
  const appendGap = (nextTargetIndex: number, nextSourceSlotIndex: number): void => {
    const targetGap = target.slice(targetIndex, nextTargetIndex);
    let targetGapIndex = 0;
    while (sourceSlotIndex < nextSourceSlotIndex) {
      const slot = sourceSlots[sourceSlotIndex++]!;
      if (slot === null) {
        if (targetGapIndex < targetGap.length) merged.push(targetGap[targetGapIndex++]!);
      } else {
        merged.push(slot);
      }
    }
    while (targetGapIndex < targetGap.length) merged.push(targetGap[targetGapIndex++]!);
    targetIndex = nextTargetIndex;
  };
  for (const pair of pairs) {
    const slotIndex = itemSlotForEntry[pair.sourceIndex]!;
    appendGap(pair.targetIndex, slotIndex);
    const entry = target[pair.targetIndex]!;
    const matched = pair.source;
    const preferSource =
      readStatus.get(entry.file) === "failed" && readStatus.get(matched.file) === "ok";
    const matchedMime = effectiveImageMime(matched.file, matched.hintType);
    merged.push({
      file: preferSource ? matched.file : entry.file,
      hintType: preferSource
        ? matchedMime || effectiveImageMime(entry.file, entry.hintType)
        : matchedMime || entry.hintType,
    });
    targetIndex = pair.targetIndex + 1;
    sourceSlotIndex = slotIndex + 1;
  }
  appendGap(target.length, sourceSlots.length);
  return merged;
}

/**
 * Reads clipboardData synchronously before a queued paste task runs. Later
 * event objects may no longer be readable, so capture the File references
 * (and unreadable positions) up front.
 */
export function snapshotClipboardImageData(
  clipboardData: ClipboardImageData | null | undefined,
): ClipboardImageData {
  if (!clipboardData) return { files: [], items: [] };
  const items: ClipboardImageItem[] = listFrom(clipboardData.items).map((item) => {
    if (!item || item.kind !== "file") return item;
    let file: File | null = null;
    try {
      file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
    } catch {
      file = null;
    }
    return {
      kind: "file",
      type: typeof item.type === "string" ? item.type : "",
      getAsFile: () => file,
    };
  });
  const files = listFrom(clipboardData.files).filter((file): file is File => Boolean(file));
  return { items, files };
}

/**
 * Returns the clipboard's image files, in clipboard order, ready to pass to
 * `attachFiles`. Non-image files and plain-text items are ignored. An image
 * exposed through both `items` and `files` is included only once.
 */
export async function clipboardImageFiles(
  clipboardData: ClipboardImageData | null | undefined,
): Promise<File[]> {
  if (!clipboardData) return [];

  const itemSlots: (ClipboardFileEntry | null)[] = [];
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
      // Keep image positions so a file still present in clipboardData.files
      // from this unreadable slot stays in clipboard order. Unreadable items
      // that declare themselves non-images (e.g. a PDF) must not take a slot
      // that a later image in files should fill.
      if (couldBeImageHint(hintType)) itemSlots.push(null);
      continue;
    }
    if (isImageCandidate(file, hintType)) itemSlots.push({ file, hintType });
  }
  const itemEntries: ClipboardFileEntry[] = [];
  const itemSlotForEntry: number[] = [];
  itemSlots.forEach((slot, slotIndex) => {
    if (!slot) return;
    itemEntries.push(slot);
    itemSlotForEntry.push(slotIndex);
  });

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
  } else {
    const { labels, readStatus } = await classifyClipboardFiles(fileEntries, itemEntries);
    const targetLabels = fileEntries.map((entry) => labels.get(entry.file) ?? null);
    const sourceLabels = itemEntries.map((entry) => labels.get(entry.file) ?? null);
    const pairs: MatchedClipboardPair[] = matchByKey(targetLabels, sourceLabels).map((pair) => ({
      targetIndex: pair.targetIndex,
      sourceIndex: pair.sourceIndex,
      source: itemEntries[pair.sourceIndex]!,
    }));
    selected = mergeClipboardEntries(
      fileEntries,
      itemSlots,
      itemSlotForEntry,
      pairs,
      readStatus,
    );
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
