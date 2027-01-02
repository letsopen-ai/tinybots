import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENTS_TOTAL_BYTES,
} from "@tinybots/protocol";
import { attachmentProblem } from "./attachments";

/**
 * Extracts image files from a paste event's clipboard data.
 *
 * Browsers expose clipboard images in different ways: Chrome/Safari populate
 * both `items` and `files`, some WebViews only fill `items`, and a few only
 * fill `files`. Items may also have empty names (or a generic `blob` name),
 * so unnamed images get a stable `pasted-image-N.<ext>` fallback name.
 *
 * Either list can be partial: one API may omit images the other still has, or
 * a file item's getAsFile() may return null. Overlapping entries are matched
 * in clipboard order; object identity is preferred, and for fresh File
 * wrappers with identical metadata the bytes themselves are compared before
 * treating them as the same image. That avoids dropping distinct screenshots
 * that merely happen to share a name and size. Unmatched images from both
 * sides are kept, and unreadable item positions are preserved as slots so
 * files from those positions stay in clipboard order. Byte comparison skips
 * items the server will reject as empty/oversized and has a total budget.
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

interface MatchedClipboardPair {
  targetIndex: number;
  sourceIndex: number;
  source: ClipboardFileEntry;
}

/**
 * Each side may offer up to six count-only candidates plus six total-aware
 * candidates. Reading both representations of all of them is bounded by this
 * constant, and the equivalence matrix is at most 12 x 12.
 */
const MAX_RECONCILE_CANDIDATES = 2 * MAX_ATTACHMENTS_PER_MESSAGE;
const MAX_COMPARISON_BYTES =
  2 * MAX_RECONCILE_CANDIDATES * MAX_ATTACHMENT_BYTES;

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
    // An unreadable clipboard file cannot be proven to be a duplicate.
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

interface ReconcileCandidate {
  index: number;
  entry: ClipboardFileEntry;
  gap: number;
}

/** Mirrors the per-file checks the attachment validator will run later. */
function isEligibleClipboardImage(entry: ClipboardFileEntry): boolean {
  const mime = effectiveImageMime(entry.file, entry.hintType);
  return (
    attachmentProblem(
      { name: entry.file.name, type: mime || entry.file.type, size: entry.file.size },
      { count: 0, bytes: 0 },
    ) === null
  );
}

/**
 * Maximum order-preserving matching of identical File references across the
 * whole lists (Hunt-Szymanski / LIS over occurrence lists). Object identity is
 * free to check, never reads bytes, and handles repeated references correctly
 * without allocating a full quadratic score table.
 */
function matchIdenticalEntries(
  target: readonly ClipboardFileEntry[],
  source: readonly ClipboardFileEntry[],
): MatchedClipboardPair[] {
  const positions = new Map<File, number[]>();
  source.forEach((entry, index) => {
    const list = positions.get(entry.file);
    if (list) list.push(index);
    else positions.set(entry.file, [index]);
  });
  interface IdentityNode {
    targetIndex: number;
    sourceIndex: number;
    previous: IdentityNode | null;
  }
  const tails: number[] = [];
  const tailNodes: IdentityNode[] = [];
  target.forEach((entry, targetIndex) => {
    const matches = positions.get(entry.file);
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
      const node: IdentityNode = {
        targetIndex,
        sourceIndex,
        previous: low > 0 ? tailNodes[low - 1]! : null,
      };
      if (low === tails.length) {
        tails.push(sourceIndex);
        tailNodes.push(node);
      } else if (sourceIndex < tails[low]!) {
        // Equal tails keep the earlier target: it leaves at least as much room
        // for later matches and gives content pairs a better chance to align.
        tails[low] = sourceIndex;
        tailNodes[low] = node;
      }
    }
  });
  const pairs: MatchedClipboardPair[] = [];
  let node: IdentityNode | null = tailNodes[tails.length - 1] ?? null;
  while (node) {
    pairs.push({
      targetIndex: node.targetIndex,
      sourceIndex: node.sourceIndex,
      source: source[node.sourceIndex]!,
    });
    node = node.previous;
  }
  return pairs.reverse();
}

/** Number of identity anchors strictly before each position. */
function anchorGaps(length: number, anchorIndexes: readonly number[]): number[] {
  const gaps = new Array<number>(length).fill(0);
  let anchor = 0;
  for (let index = 0; index < length; index += 1) {
    while (anchor < anchorIndexes.length && anchorIndexes[anchor]! < index) anchor += 1;
    gaps[index] = anchor;
  }
  return gaps;
}

/**
 * Which entries the normal attachment validator would accept from this list
 * on its own (per-file checks, six-file count cap and the total byte cap).
 * Content reconciliation is limited to these entries: rejected files remain
 * in the output for validation, and larger entries that would push the batch
 * over 24 MiB do not consume a comparison slot meant for a later small image.
 */
export interface ExistingAttachmentBytes {
  count: number;
  bytes: number;
}

/**
 * Candidate indexes union two bounded views per side:
 * - the first eligible images that fit the remaining count, ignoring total
 *   bytes (so a later small image is considered even if earlier large ones
 *   might move the total-size cutoff);
 * - the images a straightforward validator pass from this side would accept,
 *   including the running 24 MiB total budget.
 * Both views start from the real pending attachments captured when queued.
 */
function candidateIndexes(
  entries: readonly ClipboardFileEntry[],
  existing: ExistingAttachmentBytes,
): Set<number> {
  const eligible = entries.map(isEligibleClipboardImage);
  const selected = new Set<number>();
  let totalCount = existing.count;
  let totalBytes = existing.bytes;
  for (let index = 0; index < entries.length; index += 1) {
    if (totalCount >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    if (!eligible[index]) continue;
    const size = entries[index]!.file.size;
    if (totalBytes + size > MAX_ATTACHMENTS_TOTAL_BYTES) continue;
    selected.add(index);
    totalCount += 1;
    totalBytes += size;
  }
  let countOnly = existing.count;
  for (let index = 0; index < entries.length; index += 1) {
    if (countOnly >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    if (!eligible[index]) continue;
    selected.add(index);
    countOnly += 1;
  }
  return selected;
}

function reconciliationCandidates(
  entries: readonly ClipboardFileEntry[],
  pairedIndexes: ReadonlySet<number>,
  gaps: readonly number[],
  existing: ExistingAttachmentBytes,
): ReconcileCandidate[] {
  const selected = candidateIndexes(entries, existing);
  const candidates: ReconcileCandidate[] = [];
  entries.forEach((entry, index) => {
    if (!selected.has(index) || pairedIndexes.has(index)) return;
    candidates.push({ index, entry, gap: gaps[index]! });
  });
  return candidates;
}

/**
 * Pairs entries from the two lists in clipboard order (an order-preserving
 * maximum matching). Object identity is preferred over content equality so
 * that an exact wrapper match wins when identical images are present twice.
 */
function matchClipboardEntries(
  target: readonly ClipboardFileEntry[],
  source: readonly ClipboardFileEntry[],
  equivalent: readonly (readonly boolean[])[],
): MatchedClipboardPair[] {
  const targetCount = target.length;
  const sourceCount = source.length;
  // One identity match outweighs every possible content match.
  const identityWeight = Math.min(targetCount, sourceCount) + 1;
  const weightAt = (targetIndex: number, sourceIndex: number): number => {
    if (target[targetIndex]!.file === source[sourceIndex]!.file) return identityWeight;
    return equivalent[targetIndex]?.[sourceIndex] ? 1 : 0;
  };
  const scores: number[][] = Array.from({ length: targetCount + 1 }, () =>
    new Array<number>(sourceCount + 1).fill(0),
  );
  for (let targetIndex = targetCount - 1; targetIndex >= 0; targetIndex -= 1) {
    for (let sourceIndex = sourceCount - 1; sourceIndex >= 0; sourceIndex -= 1) {
      let best = Math.max(
        scores[targetIndex + 1]![sourceIndex]!,
        scores[targetIndex]![sourceIndex + 1]!,
      );
      const weight = weightAt(targetIndex, sourceIndex);
      if (weight > 0) {
        best = Math.max(best, weight + scores[targetIndex + 1]![sourceIndex + 1]!);
      }
      scores[targetIndex]![sourceIndex] = best;
    }
  }
  const pairs: MatchedClipboardPair[] = [];
  let targetIndex = 0;
  let sourceIndex = 0;
  while (targetIndex < targetCount && sourceIndex < sourceCount) {
    const weight = weightAt(targetIndex, sourceIndex);
    if (
      weight > 0 &&
      scores[targetIndex]![sourceIndex] === weight + scores[targetIndex + 1]![sourceIndex + 1]!
    ) {
      pairs.push({ targetIndex, sourceIndex, source: source[sourceIndex]! });
      targetIndex += 1;
      sourceIndex += 1;
    } else if (scores[targetIndex]![sourceIndex] === scores[targetIndex + 1]![sourceIndex]) {
      targetIndex += 1;
    } else {
      sourceIndex += 1;
    }
  }
  return pairs;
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
 * Returns the clipboard's image files, in clipboard order, ready to pass to
 * `attachFiles`. Non-image files and plain-text items are ignored. An image
 * exposed through both `items` and `files` is included only once.
 */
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

export interface ClipboardImageOptions {
  /** Pending attachments already in the composer, counted by the batch cap. */
  existing?: ExistingAttachmentBytes;
}

export async function clipboardImageFiles(
  clipboardData: ClipboardImageData | null | undefined,
  options: ClipboardImageOptions = {},
): Promise<File[]> {
  if (!clipboardData) return [];
  const existing = options.existing ?? { count: 0, bytes: 0 };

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
    const identityPairs = matchIdenticalEntries(fileEntries, itemEntries);
    const pairedTargets = new Set(identityPairs.map((pair) => pair.targetIndex));
    const pairedSources = new Set(identityPairs.map((pair) => pair.sourceIndex));
    const targetGaps = anchorGaps(
      fileEntries.length,
      identityPairs.map((pair) => pair.targetIndex),
    );
    const sourceGaps = anchorGaps(
      itemEntries.length,
      identityPairs.map((pair) => pair.sourceIndex),
    );
    const fileCandidates = reconciliationCandidates(
      fileEntries,
      pairedTargets,
      targetGaps,
      existing,
    );
    const itemCandidates = reconciliationCandidates(
      itemEntries,
      pairedSources,
      sourceGaps,
      existing,
    );

    let contentPairs: MatchedClipboardPair[] = [];
    if (fileCandidates.length > 0 && itemCandidates.length > 0) {
      const bytesCache = new Map<File, Promise<Uint8Array | null>>();
      let comparisonBytes = 0;
      const bytesFor = (file: File): Promise<Uint8Array | null> | null => {
        // Accepted candidates are individually within MAX_ATTACHMENT_BYTES;
        // the total budget still bounds comparison work for both lists.
        if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) return null;
        const cached = bytesCache.get(file);
        if (cached) return cached;
        if (comparisonBytes + file.size > MAX_COMPARISON_BYTES) return null;
        comparisonBytes += file.size;
        const bytes = readFileBytes(file);
        bytesCache.set(file, bytes);
        return bytes;
      };
      const equivalent = await Promise.all(
        fileCandidates.map(async (fileCandidate) => {
          const fileEntry = fileCandidate.entry;
          const fileKey = fingerprint(fileEntry.file, fileEntry.hintType);
          return Promise.all(
            itemCandidates.map(async (itemCandidate) => {
              // Never match across an identity anchor: that would make the
              // combined pair list cross and break clipboard order.
              if (fileCandidate.gap !== itemCandidate.gap) return false;
              const itemEntry = itemCandidate.entry;
              if (fileEntry.file === itemEntry.file) return true;
              if (fileKey !== fingerprint(itemEntry.file, itemEntry.hintType)) return false;
              const leftPromise = bytesFor(fileEntry.file);
              const rightPromise = bytesFor(itemEntry.file);
              if (!leftPromise || !rightPromise) return false;
              const [left, right] = await Promise.all([leftPromise, rightPromise]);
              return left !== null && right !== null && bytesEqual(left, right);
            }),
          );
        }),
      );
      contentPairs = matchClipboardEntries(
        fileCandidates.map((candidate) => candidate.entry),
        itemCandidates.map((candidate) => candidate.entry),
        equivalent,
      ).map((pair) => ({
        targetIndex: fileCandidates[pair.targetIndex]!.index,
        sourceIndex: itemCandidates[pair.sourceIndex]!.index,
        source: pair.source,
      }));
    }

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
