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
 * 1. Exact `File` object identity is matched across the full lists first
 *    (maximum order-preserving matching).
 * 2. Within each gap between identity anchors, remaining entries whose
 *    fingerprint `(name, effective MIME, size)` appears on both sides are
 *    reconciled:
 *    - Entries with `0 < size <= MAX_ATTACHMENT_BYTES` are byte-compared
 *      within a fixed global read budget (`MAX_BYTE_COMPARE_PER_SIDE` entries
 *      per side and `MAX_COMPARISON_BYTES` total), so distinct same-metadata
 *      images stay distinct.
 *    - Oversized (`size > MAX_ATTACHMENT_BYTES`) and empty (`size <= 0`)
 *      entries are never read and fall back to a metadata-only equivalence
 *      class, collapsing duplicate fresh wrappers deterministically without
 *      byte reads.
 *    - Over-budget or unreadable entries also use the metadata-only fallback
 *      class, pairing repeated same-fingerprint entries one-to-one in order so
 *      very large identical clipboard lists stay bounded in reads without
 *      exploding into duplicates.
 *
 * Unmatched images from both sides are kept, and unreadable item positions are
 * preserved as slots so files from those positions stay in clipboard order.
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
 * at most 12 entries read per side (2x the per-message cap) and at most
 * `2 * 12 * MAX_ATTACHMENT_BYTES` bytes read in total. Entries beyond this
 * budget fall back to a metadata-only equivalence class.
 */
export const MAX_BYTE_COMPARE_PER_SIDE = 2 * MAX_ATTACHMENTS_PER_MESSAGE;
const MAX_COMPARISON_BYTES =
  2 * MAX_BYTE_COMPARE_PER_SIDE * MAX_ATTACHMENT_BYTES;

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
 * Maximum order-preserving matching by key (Hunt-Szymanski / LIS over source
 * occurrence lists). `null` keys never match. Equal-tail ties keep the earlier
 * target index, leaving at least as much room for later matches and helping
 * fresh wrappers align in subsequent gap reconciliation.
 */
function matchByKey<K>(
  targetKeys: readonly (K | null)[],
  sourceKeys: readonly (K | null)[],
): { targetIndex: number; sourceIndex: number }[] {
  const positions = new Map<K, number[]>();
  sourceKeys.forEach((key, index) => {
    if (key === null) return;
    const list = positions.get(key);
    if (list) list.push(index);
    else positions.set(key, [index]);
  });
  interface MatchNode {
    targetIndex: number;
    sourceIndex: number;
    previous: MatchNode | null;
  }
  const tails: number[] = [];
  const tailNodes: MatchNode[] = [];
  targetKeys.forEach((key, targetIndex) => {
    if (key === null) return;
    const matches = positions.get(key);
    if (!matches) return;
    // Descending source positions keep one target entry from extending itself.
    for (let cursor = matches.length - 1; cursor >= 0; cursor -= 1) {
      const sourceIndex = matches[cursor]!;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (tails[middle]! < sourceIndex) low = middle + 1;
        else high = middle;
      }
      const node: MatchNode = {
        targetIndex,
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
  });
  const pairs: { targetIndex: number; sourceIndex: number }[] = [];
  let node: MatchNode | null = tailNodes[tails.length - 1] ?? null;
  while (node) {
    pairs.push({ targetIndex: node.targetIndex, sourceIndex: node.sourceIndex });
    node = node.previous;
  }
  return pairs.reverse();
}

interface GapSlice {
  targetStart: number;
  targetEnd: number;
  sourceStart: number;
  sourceEnd: number;
}

function anchorGapSlices(
  targetLength: number,
  sourceLength: number,
  anchors: readonly MatchedClipboardPair[],
): GapSlice[] {
  const gaps: GapSlice[] = [];
  let targetStart = 0;
  let sourceStart = 0;
  for (const anchor of anchors) {
    if (targetStart < anchor.targetIndex && sourceStart < anchor.sourceIndex) {
      gaps.push({
        targetStart,
        targetEnd: anchor.targetIndex,
        sourceStart,
        sourceEnd: anchor.sourceIndex,
      });
    }
    targetStart = anchor.targetIndex + 1;
    sourceStart = anchor.sourceIndex + 1;
  }
  if (targetStart < targetLength && sourceStart < sourceLength) {
    gaps.push({
      targetStart,
      targetEnd: targetLength,
      sourceStart,
      sourceEnd: sourceLength,
    });
  }
  return gaps;
}

/**
 * Reconciles entries inside every gap between exact-identity anchors.
 * Entries whose fingerprint appears on both sides of a gap are assigned either
 * a byte-verified class (`b:<fpId>:<variant>`) when within the fixed global
 * read budget and size bounds, or a metadata-only fallback class (`m:<fpId>`)
 * when oversized, empty, unreadable, or beyond the read budget.
 */
async function reconcileGaps(
  fileEntries: readonly ClipboardFileEntry[],
  itemEntries: readonly ClipboardFileEntry[],
  identityPairs: readonly MatchedClipboardPair[],
): Promise<MatchedClipboardPair[]> {
  const gaps = anchorGapSlices(fileEntries.length, itemEntries.length, identityPairs);
  if (gaps.length === 0) return [];

  const fileFps = fileEntries.map((entry) => fingerprint(entry.file, entry.hintType));
  const itemFps = itemEntries.map((entry) => fingerprint(entry.file, entry.hintType));

  const fpIds = new Map<string, number>();
  const fpIdFor = (fp: string): number => {
    const existing = fpIds.get(fp);
    if (existing !== undefined) return existing;
    const next = fpIds.size;
    fpIds.set(fp, next);
    return next;
  };

  const bytesCache = new Map<File, Promise<Uint8Array | null>>();
  let targetReads = 0;
  let sourceReads = 0;
  let comparisonBytes = 0;

  const scheduleRead = (file: File, side: "target" | "source"): Promise<Uint8Array | null> | null => {
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) return null;
    const cached = bytesCache.get(file);
    if (cached) return cached;
    const sideCount = side === "target" ? targetReads : sourceReads;
    if (sideCount >= MAX_BYTE_COMPARE_PER_SIDE) return null;
    if (comparisonBytes + file.size > MAX_COMPARISON_BYTES) return null;
    if (side === "target") targetReads += 1;
    else sourceReads += 1;
    comparisonBytes += file.size;
    const promise = readFileBytes(file);
    bytesCache.set(file, promise);
    return promise;
  };

  interface PreparedGap {
    slice: GapSlice;
    targetPending: ({ fpId: number; bytes: Promise<Uint8Array | null> | null } | null)[];
    sourcePending: ({ fpId: number; bytes: Promise<Uint8Array | null> | null } | null)[];
  }

  const prepared: PreparedGap[] = [];
  for (const slice of gaps) {
    const targetFps = new Set<string>();
    for (let index = slice.targetStart; index < slice.targetEnd; index += 1) {
      targetFps.add(fileFps[index]!);
    }
    const sharedFps = new Set<string>();
    for (let index = slice.sourceStart; index < slice.sourceEnd; index += 1) {
      const fp = itemFps[index]!;
      if (targetFps.has(fp)) sharedFps.add(fp);
    }
    if (sharedFps.size === 0) continue;

    const targetPending: ({ fpId: number; bytes: Promise<Uint8Array | null> | null } | null)[] = [];
    for (let index = slice.targetStart; index < slice.targetEnd; index += 1) {
      const fp = fileFps[index]!;
      if (!sharedFps.has(fp)) {
        targetPending.push(null);
        continue;
      }
      targetPending.push({
        fpId: fpIdFor(fp),
        bytes: scheduleRead(fileEntries[index]!.file, "target"),
      });
    }

    const sourcePending: ({ fpId: number; bytes: Promise<Uint8Array | null> | null } | null)[] = [];
    for (let index = slice.sourceStart; index < slice.sourceEnd; index += 1) {
      const fp = itemFps[index]!;
      if (!sharedFps.has(fp)) {
        sourcePending.push(null);
        continue;
      }
      sourcePending.push({
        fpId: fpIdFor(fp),
        bytes: scheduleRead(itemEntries[index]!.file, "source"),
      });
    }

    prepared.push({ slice, targetPending, sourcePending });
  }

  if (prepared.length === 0) return [];

  const resolvedBytes = new Map<File, Uint8Array | null>();
  await Promise.all(
    Array.from(bytesCache.entries(), async ([file, promise]) => {
      resolvedBytes.set(file, await promise);
    }),
  );

  const distinctBytesByFp = new Map<number, Uint8Array[]>();
  const labelFor = (
    item: { fpId: number; bytes: Promise<Uint8Array | null> | null } | null,
    file: File,
  ): string | null => {
    if (!item) return null;
    if (!item.bytes) return `m:${item.fpId}`;
    const bytes = resolvedBytes.get(file) ?? null;
    if (!bytes) return `m:${item.fpId}`;
    let variants = distinctBytesByFp.get(item.fpId);
    if (!variants) {
      variants = [];
      distinctBytesByFp.set(item.fpId, variants);
    }
    for (let index = 0; index < variants.length; index += 1) {
      if (bytesEqual(variants[index]!, bytes)) return `b:${item.fpId}:${index}`;
    }
    const id = variants.length;
    variants.push(bytes);
    return `b:${item.fpId}:${id}`;
  };

  const contentPairs: MatchedClipboardPair[] = [];
  for (const { slice, targetPending, sourcePending } of prepared) {
    const targetLabels = targetPending.map((item, offset) =>
      labelFor(item, fileEntries[slice.targetStart + offset]!.file),
    );
    const sourceLabels = sourcePending.map((item, offset) =>
      labelFor(item, itemEntries[slice.sourceStart + offset]!.file),
    );
    for (const pair of matchByKey(targetLabels, sourceLabels)) {
      const targetIndex = slice.targetStart + pair.targetIndex;
      const sourceIndex = slice.sourceStart + pair.sourceIndex;
      contentPairs.push({
        targetIndex,
        sourceIndex,
        source: itemEntries[sourceIndex]!,
      });
    }
  }
  return contentPairs;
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
    merged.push({
      file: entry.file,
      hintType: matched.hintType || matched.file.type || entry.hintType,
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
    const identityPairs: MatchedClipboardPair[] = matchByKey(
      fileEntries.map((entry) => entry.file),
      itemEntries.map((entry) => entry.file),
    ).map((pair) => ({
      targetIndex: pair.targetIndex,
      sourceIndex: pair.sourceIndex,
      source: itemEntries[pair.sourceIndex]!,
    }));
    const contentPairs = await reconcileGaps(fileEntries, itemEntries, identityPairs);
    const pairs = [...identityPairs, ...contentPairs].sort(
      (left, right) => left.targetIndex - right.targetIndex,
    );
    selected = mergeClipboardEntries(fileEntries, itemSlots, itemSlotForEntry, pairs);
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
