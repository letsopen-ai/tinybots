import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@tinybots/protocol";
import { attachmentProblem } from "../src/lib/attachments";
import { clipboardImageFiles, MAX_BYTE_COMPARED_FILES } from "../src/lib/clipboard-images";

function fileOf(bytes: number[] | Uint8Array, name: string, type: string): File {
  return new File([Uint8Array.from(bytes)], name, { type });
}

function png(name = "image.png", bytes: number[] = [1, 2, 3]): File {
  return fileOf(bytes, name, "image/png");
}

function item(file: File, type = file.type) {
  return { kind: "file", type, getAsFile: () => file };
}

describe("clipboardImageFiles", () => {
  it("returns nothing for missing, empty or text-only clipboard data", async () => {
    expect(await clipboardImageFiles(null)).toEqual([]);
    expect(await clipboardImageFiles(undefined)).toEqual([]);
    expect(await clipboardImageFiles({})).toEqual([]);
    expect(await clipboardImageFiles({ files: [], items: [] })).toEqual([]);
    expect(
      await clipboardImageFiles({
        files: [],
        items: [{ kind: "string", type: "text/plain", getAsFile: () => png() }],
      }),
    ).toEqual([]);
  });

  it("reads images from items when files is empty, ignoring string items", async () => {
    const photo = png("items.png");
    const getAsFile = vi.fn(() => photo);
    const stringGetAsFile = vi.fn(() => png("should-not-be-read.png"));
    const result = await clipboardImageFiles({
      files: [],
      items: [
        { kind: "string", type: "text/plain", getAsFile: stringGetAsFile },
        { kind: "file", type: "image/png", getAsFile },
      ],
    });
    expect(result).toEqual([photo]);
    expect(result[0]).toBe(photo);
    expect(getAsFile).toHaveBeenCalledTimes(1);
    expect(stringGetAsFile).not.toHaveBeenCalled();
  });

  it("falls back to clipboardData.files when items are missing or empty", async () => {
    const photo = png("files.png");
    expect(await clipboardImageFiles({ files: [photo] })).toEqual([photo]);
    expect(await clipboardImageFiles({ files: [photo], items: [] })).toEqual([photo]);
    const result = await clipboardImageFiles({ files: [photo] });
    expect(result[0]).toBe(photo);
  });

  it("keeps only image files, in clipboard order", async () => {
    const pdf = fileOf([1], "report.pdf", "application/pdf");
    const notes = fileOf([2], "notes.txt", "text/plain");
    const unknown = fileOf([3], "archive.bin", "");
    const first = png("first.png");
    const second = fileOf([4, 5], "second.webp", "image/webp");
    const result = await clipboardImageFiles({
      files: [pdf, first, notes, unknown, second],
    });
    expect(result.map((file) => file.name)).toEqual(["first.png", "second.webp"]);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
  });

  it("keeps multiple images from one source even when their metadata matches", async () => {
    const one = png("shot.png", [1, 2]);
    const two = png("shot.png", [1, 2]);
    const result = await clipboardImageFiles({ files: [one, two] });
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(one);
    expect(result[1]).toBe(two);
  });

  it("includes an image only once when items and files both describe the same bytes", async () => {
    const sameObject = png("same.png");
    expect(
      await clipboardImageFiles({
        items: [{ kind: "file", type: "image/png", getAsFile: () => sameObject }],
        files: [sameObject],
      }),
    ).toEqual([sameObject]);

    // Some browsers hand back a fresh File wrapper for the same clipboard item.
    const fromItems = png("equivalent.png", [7, 8, 9]);
    const fromFiles = png("equivalent.png", [7, 8, 9]);
    const equivalent = await clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => fromItems }],
      files: [fromFiles],
    });
    expect(equivalent).toHaveLength(1);
    expect(equivalent[0]).toBe(fromFiles);
  });

  it("keeps distinct images that share a name, MIME type and size but have different bytes", async () => {
    const fromItems = png("same.png", [1, 2, 3]);
    const fromFiles = png("same.png", [1, 2, 4]);
    const result = await clipboardImageFiles({
      items: [item(fromItems)],
      files: [fromFiles],
    });
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(fromItems);
    expect(result[1]).toBe(fromFiles);
  });

  it("keeps every files image when items only exposes one of two same-looking images", async () => {
    const first = png("shot.png", [1, 2]);
    const second = png("shot.png", [3, 4]);
    const firstReadable = await clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => first }],
      files: [first, second],
    });
    expect(firstReadable).toEqual([first, second]);
    expect(firstReadable[0]).toBe(first);
    expect(firstReadable[1]).toBe(second);

    // Items can expose only the second image while files still holds both, in
    // clipboard order; neither may be dropped or swapped.
    const a = png("same.png", [4, 5]);
    const b = png("same.png", [6, 7]);
    const secondReadable = await clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => b }],
      files: [a, b],
    });
    expect(secondReadable).toEqual([a, b]);
    expect(secondReadable[0]).toBe(a);
    expect(secondReadable[1]).toBe(b);

    // An image only readable through getAsFile() is appended, not lost.
    const listed = png("listed.png", [6]);
    const itemsOnly = png("items-only.png", [7, 8]);
    const mixed = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => listed },
        { kind: "file", type: "image/png", getAsFile: () => itemsOnly },
      ],
      files: [listed],
    });
    expect(mixed).toEqual([listed, itemsOnly]);
  });

  it("preserves images when an unreadable item slot hides which file is listed", async () => {
    const a = png("same.png", [1, 2]);
    const b = png("same.png", [3, 4]);
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => b },
      ],
      files: [a],
    });
    expect(result).toEqual([a, b]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);

    // If files has both images, the readable item matches its own file only.
    const listed = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => b },
      ],
      files: [a, b],
    });
    expect(listed).toEqual([a, b]);
  });

  it("keeps every distinct image in a partial overlap of items and files", async () => {
    const a = png("same.png", [1, 2]);
    const b = png("same.png", [3, 4]);
    const c = png("third.png", [5, 6]);
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => a },
        { kind: "file", type: "image/png", getAsFile: () => c },
      ],
      files: [c, b],
    });
    expect(result).toEqual([a, c, b]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(c);
    expect(result[2]).toBe(b);

    // A fresh wrapper for the shared image is matched by bytes, not metadata
    // alone, so A and B remain distinct while C stays deduplicated.
    const cWrapper = png("third.png", [5, 6]);
    const wrapped = await clipboardImageFiles({
      items: [item(a), item(c)],
      files: [cWrapper, b],
    });
    expect(wrapped).toEqual([a, cWrapper, b]);
  });

  it("uses a fresh wrapper for the same bytes instead of duplicating it in a partial batch", async () => {
    const a = png("other.png", [9]);
    const b = png("same.png", [7, 8]);
    const bWrapper = png("same.png", [7, 8]);
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => null },
        item(b),
      ],
      files: [a, bWrapper],
    });
    expect(result).toEqual([a, bWrapper]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(bWrapper);
  });

  it("keeps clipboard order when an unreadable item slot sits between readable images", async () => {
    const a = png("same.png", [1, 2]);
    const b = png("same.png", [3, 4]);
    const c = png("third.png", [5, 6]);
    const result = await clipboardImageFiles({
      items: [
        item(a),
        { kind: "file", type: "image/png", getAsFile: () => null },
        item(c),
      ],
      files: [b, c],
    });
    expect(result).toEqual([a, b, c]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(c);
  });

  it("ignores unreadable non-image items when placing file entries in order", async () => {
    const a = png("same.png", [1, 2]);
    const b = png("same.png", [3, 4]);
    const c = png("third.png", [5, 6]);
    const pdf = fileOf([9], "report.pdf", "application/pdf");
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "application/pdf", getAsFile: () => null },
        item(a),
        { kind: "file", type: "image/png", getAsFile: () => null },
        item(c),
      ],
      files: [pdf, b, c],
    });
    expect(result).toEqual([a, b, c]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(c);
  });

  it("collapses oversized and empty fresh wrappers by metadata without reading bytes", async () => {
    const itemFile = png("huge.png", [1, 2]);
    const fileFile = png("huge.png", [1, 2]);
    const itemRead = vi.fn(async () => new ArrayBuffer(0));
    const fileRead = vi.fn(async () => new ArrayBuffer(0));
    for (const file of [itemFile, fileFile]) {
      Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    }
    Object.defineProperty(itemFile, "arrayBuffer", { value: itemRead });
    Object.defineProperty(fileFile, "arrayBuffer", { value: fileRead });

    const oversized = await clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => itemFile }],
      files: [fileFile],
    });
    expect(oversized).toEqual([fileFile]);
    expect(itemRead).not.toHaveBeenCalled();
    expect(fileRead).not.toHaveBeenCalled();

    const emptyItem = fileOf([], "empty.png", "image/png");
    const emptyFile = fileOf([], "empty.png", "image/png");
    const emptyItemRead = vi.fn(async () => new ArrayBuffer(0));
    const emptyFileRead = vi.fn(async () => new ArrayBuffer(0));
    Object.defineProperty(emptyItem, "arrayBuffer", { value: emptyItemRead });
    Object.defineProperty(emptyFile, "arrayBuffer", { value: emptyFileRead });

    const empty = await clipboardImageFiles({
      items: [item(emptyItem)],
      files: [emptyFile],
    });
    expect(empty).toEqual([emptyFile]);
    expect(emptyItemRead).not.toHaveBeenCalled();
    expect(emptyFileRead).not.toHaveBeenCalled();
  });

  it("dedupes every valid large image within the bounded byte comparison budget", async () => {
    const names = ["one.png", "two.png", "three.png"];
    const spies = new Map<string, ReturnType<typeof vi.fn>>();
    const make = (name: string, side: string) => {
      const file = png(name, [1, 2, 3]);
      Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES });
      const read = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
      spies.set(`${side}:${name}`, read);
      Object.defineProperty(file, "arrayBuffer", { value: read });
      return file;
    };
    const itemFiles = names.map((name) => make(name, "item"));
    const fileFiles = names.map((name) => make(name, "file"));

    const result = await clipboardImageFiles({
      items: itemFiles.map((file) => item(file)),
      files: fileFiles,
    });
    expect(result).toEqual(fileFiles);
    for (const name of names) {
      expect(spies.get(`item:${name}`)).toHaveBeenCalledTimes(1);
      expect(spies.get(`file:${name}`)).toHaveBeenCalledTimes(1);
    }
  });

  it("bounds comparison work for huge lists of identical images without duplicating entries", async () => {
    const reads: ReturnType<typeof vi.fn>[] = [];
    const make = () => {
      const file = png("shot.png", [1, 2, 3]);
      const read = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
      reads.push(read);
      Object.defineProperty(file, "arrayBuffer", { value: read });
      return file;
    };
    const itemFiles = Array.from({ length: 100 }, make);
    const fileFiles = Array.from({ length: 100 }, make);

    const result = await clipboardImageFiles({
      items: itemFiles.map((file) => item(file)),
      files: fileFiles,
    });
    // The shared fingerprint group (200 unique wrappers) exceeds the global
    // all-or-nothing byte-comparison budget, so it skips byte reads completely
    // and aligns in linear time via the metadata-only fallback class.
    const totalReads = reads.reduce((sum, read) => sum + read.mock.calls.length, 0);
    expect(totalReads).toBe(0);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(result).toHaveLength(100);
    expect(result).toEqual(fileFiles);

    // Constant-label lists of different lengths also collapse cleanly with zero reads.
    const shorter = await clipboardImageFiles({
      items: itemFiles.slice(0, 95).map((file) => item(file)),
      files: fileFiles,
    });
    expect(shorter).toHaveLength(100);
    expect(shorter).toEqual(fileFiles);
    expect(reads.reduce((sum, read) => sum + read.mock.calls.length, 0)).toBe(0);
  });

  it("allocates byte-comparison budget per fingerprint group so uneven lists cannot duplicate a valid image", async () => {
    const bmpReads: ReturnType<typeof vi.fn>[] = [];
    const makeBmp = (byte: number) => {
      const file = fileOf([1, byte], "scan.bmp", "image/bmp");
      const read = vi.fn(async () => new Uint8Array([1, byte]).buffer as ArrayBuffer);
      bmpReads.push(read);
      Object.defineProperty(file, "arrayBuffer", { value: read });
      return file;
    };
    const fileBmps = Array.from({ length: 12 }, (_, index) => makeBmp(index));
    const itemBmps = Array.from({ length: 11 }, (_, index) => makeBmp(index + 1));

    const fileTiny = png("tiny.png", [7, 8, 9]);
    const itemTiny = png("tiny.png", [7, 8, 9]);
    const fileTinyRead = vi.fn(async () => new Uint8Array([7, 8, 9]).buffer as ArrayBuffer);
    const itemTinyRead = vi.fn(async () => new Uint8Array([7, 8, 9]).buffer as ArrayBuffer);
    Object.defineProperty(fileTiny, "arrayBuffer", { value: fileTinyRead });
    Object.defineProperty(itemTiny, "arrayBuffer", { value: itemTinyRead });

    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/bmp", getAsFile: () => null },
        ...itemBmps.map((file) => item(file)),
        item(itemTiny),
      ],
      files: [...fileBmps, fileTiny],
    });
    // The 23 BMP wrappers fit within MAX_BYTE_COMPARED_FILES (24), leaving 1
    // slot — too small for the 2-wrapper tiny.png group, so tiny.png skips byte
    // reads on both sides together and matches via metadata fallback.
    expect(bmpReads.reduce((sum, read) => sum + read.mock.calls.length, 0)).toBe(23);
    expect(23).toBeLessThanOrEqual(MAX_BYTE_COMPARED_FILES);
    expect(fileTinyRead).not.toHaveBeenCalled();
    expect(itemTinyRead).not.toHaveBeenCalled();
    expect(result).toEqual([...fileBmps, fileTiny]);
    expect(result.filter((file) => file.name === "tiny.png")).toEqual([fileTiny]);

    const accepted: File[] = [];
    const budget = { count: 0, bytes: 0 };
    for (const file of result) {
      if (attachmentProblem(file, budget) === null) {
        accepted.push(file);
        budget.count += 1;
        budget.bytes += file.size;
      }
    }
    expect(accepted).toEqual([fileTiny]);
  });

  it("pairs a readable wrapper with an unreadable fresh wrapper and keeps the readable file in either direction", async () => {
    const makeReadable = (name: string) => {
      const file = png(name, [4, 5, 6]);
      const read = vi.fn(async () => new Uint8Array([4, 5, 6]).buffer as ArrayBuffer);
      Object.defineProperty(file, "arrayBuffer", { value: read });
      return { file, read };
    };
    const makeUnreadable = (name: string) => {
      const file = png(name, [4, 5, 6]);
      const read = vi.fn(async () => {
        throw new Error("clipboard read failed");
      });
      Object.defineProperty(file, "arrayBuffer", { value: read });
      return { file, read };
    };

    // Direction 1: files wrapper readable, items wrapper fails to read.
    const readableFile = makeReadable("photo.png");
    const unreadableItem = makeUnreadable("photo.png");
    const fromTarget = await clipboardImageFiles({
      items: [item(unreadableItem.file)],
      files: [readableFile.file],
    });
    expect(fromTarget).toEqual([readableFile.file]);
    expect(fromTarget[0]).toBe(readableFile.file);
    expect(readableFile.read).toHaveBeenCalledTimes(1);
    expect(unreadableItem.read).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await fromTarget[0]!.arrayBuffer())).toEqual(Uint8Array.from([4, 5, 6]));

    // Direction 2: files wrapper fails to read, items wrapper readable.
    const unreadableFile = makeUnreadable("photo.png");
    const readableItem = makeReadable("photo.png");
    const fromSource = await clipboardImageFiles({
      items: [item(readableItem.file)],
      files: [unreadableFile.file],
    });
    expect(fromSource).toEqual([readableItem.file]);
    expect(fromSource[0]).toBe(readableItem.file);
    expect(unreadableFile.read).toHaveBeenCalledTimes(1);
    expect(readableItem.read).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await fromSource[0]!.arrayBuffer())).toEqual(Uint8Array.from([4, 5, 6]));
  });

  it("aligns repeated references with fresh wrappers without creating a third copy", async () => {
    const a = png("a.png", [1, 2, 3]);
    const freshCopy = png("a.png", [1, 2, 3]);

    const filesDouble = await clipboardImageFiles({
      items: [item(freshCopy), item(a)],
      files: [a, a],
    });
    expect(filesDouble).toEqual([a, a]);

    const itemsDouble = await clipboardImageFiles({
      items: [item(a), item(a)],
      files: [freshCopy, a],
    });
    expect(itemsDouble).toEqual([freshCopy, a]);

    const filesDoubleSwapped = await clipboardImageFiles({
      items: [item(a), item(freshCopy)],
      files: [a, a],
    });
    expect(filesDoubleSwapped).toEqual([a, a]);

    const itemsDoubleSwapped = await clipboardImageFiles({
      items: [item(a), item(a)],
      files: [a, freshCopy],
    });
    expect(itemsDoubleSwapped).toEqual([a, freshCopy]);

    for (const batch of [filesDouble, itemsDouble, filesDoubleSwapped, itemsDoubleSwapped]) {
      const accepted: File[] = [];
      const budget = { count: 0, bytes: 0 };
      for (const file of batch) {
        if (attachmentProblem(file, budget) === null) {
          accepted.push(file);
          budget.count += 1;
          budget.bytes += file.size;
        }
      }
      expect(accepted).toHaveLength(2);
    }

    // Distinct bytes sharing the same metadata still remain separate.
    const distinct = png("a.png", [9, 9, 9]);
    const distinctResult = await clipboardImageFiles({
      items: [item(distinct), item(a)],
      files: [a, a],
    });
    expect(distinctResult).toEqual([distinct, a, a]);
  });

  it("collapses overlapping unsupported images exposed through fresh wrappers alongside valid images", async () => {
    const itemBmp = fileOf([1, 2, 3], "scan.bmp", "image/bmp");
    const fileBmp = fileOf([1, 2, 3], "scan.bmp", "image/bmp");
    const itemPng = png("good.png", [4, 5, 6]);
    const filePng = png("good.png", [4, 5, 6]);

    const result = await clipboardImageFiles({
      items: [item(itemBmp), item(itemPng)],
      files: [fileBmp, filePng],
    });
    expect(result).toEqual([fileBmp, filePng]);
    expect(result[0]).toBe(fileBmp);
    expect(result[1]).toBe(filePng);

    // Unsupported small images are still byte-compared, so distinct bitmaps
    // with the same metadata are not collapsed together.
    const otherBmp = fileOf([1, 2, 9], "scan.bmp", "image/bmp");
    const distinct = await clipboardImageFiles({
      items: [item(itemBmp)],
      files: [otherBmp],
    });
    expect(distinct).toEqual([itemBmp, otherBmp]);
  });

  it("keeps rejected entries for validation without letting them crowd out eligible images", async () => {
    const bmp = fileOf([0, 1], "scan.bmp", "image/bmp");
    const a = png("a.png", [1]);
    const b = png("b.png", [2]);
    const c = png("c.png", [3]);
    const d = png("d.png", [4]);
    const e = png("e.png", [5]);
    const f = png("f.png", [6]);
    const files = [bmp, a, b, c, d, e, f];
    const itemsFull = files.map((file) => item(file));
    const itemsWithoutE = [bmp, a, b, c, d, f].map((file) => item(file));

    const fromFullItems = await clipboardImageFiles({ items: itemsFull, files });
    expect(fromFullItems).toEqual([bmp, a, b, c, d, e, f]);
    for (const [index, file] of [bmp, a, b, c, d, e, f].entries()) {
      expect(fromFullItems[index]).toBe(file);
    }

    const fromPartialItems = await clipboardImageFiles({
      items: itemsWithoutE,
      files,
    });
    expect(fromPartialItems).toEqual([bmp, a, b, c, d, e, f]);
    for (const [index, file] of [bmp, a, b, c, d, e, f].entries()) {
      expect(fromPartialItems[index]).toBe(file);
    }
  });

  it("uses the effective MIME when choosing eligible images for reconciliation", async () => {
    const bitmaps = [0, 1, 2, 3, 4, 5].map((index) =>
      fileOf([0, index], `scan-${index}.bmp`, "application/octet-stream"),
    );
    const tiny = png("tiny.png", [9]);
    const entries = [...bitmaps, tiny];
    const result = await clipboardImageFiles({
      items: entries.map((file) => item(file, "image/bmp")),
      files: entries,
    });
    expect(result.map((file) => file.name)).toEqual([
      "scan-0.bmp",
      "scan-1.bmp",
      "scan-2.bmp",
      "scan-3.bmp",
      "scan-4.bmp",
      "scan-5.bmp",
      "tiny.png",
    ]);
    for (const file of result.slice(0, 6)) expect(file.type).toBe("image/bmp");
    expect(result[6]).toBe(tiny);
  });

  it("reconciles identical File references across the whole list", async () => {
    const largeSize = 5 * 1024 * 1024;
    const large = Array.from({ length: 12 }, (_, offset) => {
      const file = png(`large-${offset + 1}.png`, [offset + 1]);
      Object.defineProperty(file, "size", { value: largeSize });
      return file;
    });
    const tiny = png("tiny.png", [7]);
    const entries = [...large, tiny];
    const result = await clipboardImageFiles({
      items: entries.map((file) => item(file)),
      files: entries,
    });
    expect(result).toHaveLength(13);
    expect(result).toEqual(entries);
    for (const [index, file] of entries.entries()) expect(result[index]).toBe(file);
  });

  it("reconciles a tiny image after large wrappers that the total-size cap rejects", async () => {
    const largeSize = 5 * 1024 * 1024;
    const large = (): File[] =>
      Array.from({ length: 6 }, (_, offset) => {
        const file = png(`large-${offset + 1}.png`, [offset + 1]);
        Object.defineProperty(file, "size", { value: largeSize });
        return file;
      });
    const itemFiles = large();
    const fileFiles = large();
    const itemTiny = png("tiny.png", [7]);
    const fileTiny = png("tiny.png", [7]);

    const result = await clipboardImageFiles({
      items: [...itemFiles, itemTiny].map((file) => item(file)),
      files: [...fileFiles, fileTiny],
    });
    // Only four 5 MiB files fit the 24 MiB cap; the fifth/sixth are rejected
    // by validation, and the tiny image after them must attach exactly once.
    expect(result.filter((file) => file.name === "tiny.png")).toEqual([fileTiny]);
    for (let index = 1; index <= 4; index += 1) {
      expect(result.filter((file) => file.name === `large-${index}.png`)).toHaveLength(1);
    }
  });

  it("handles repeated File references and an unreadable first slot without replaying images", async () => {
    const a = png("a.png", [1]);
    const b = png("b.png", [2]);
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => null },
        item(b),
        item(a),
      ],
      files: [a, b, a],
    });
    expect(result).toEqual([a, b, a]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(a);
  });

  it("breaks equal identity-anchor ties using the fresh wrappers they preserve", async () => {
    const a = png("a.png", [1]);
    const b = png("b.png", [2]);
    const bp = png("b.png", [2]);
    const ap = png("a.png", [1]);
    const result = await clipboardImageFiles({
      items: [item(a), item(bp), item(ap)],
      files: [a, b, a],
    });
    expect(result).toEqual([a, b, a]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(a);
  });

  it("reconciles a tiny image when the other list adds a leading image", async () => {
    const largeSize = MAX_ATTACHMENT_BYTES;
    const freshLarge = () =>
      [1, 2, 3, 4].map((index) => {
        const file = png(`large-${index}.png`, [index]);
        Object.defineProperty(file, "size", { value: largeSize });
        return file;
      });
    const fileLarge = freshLarge();
    const itemLarge = freshLarge();
    const leading = png("leading.png", [9]);
    Object.defineProperty(leading, "size", { value: 1024 * 1024 });
    const itemTiny = png("tiny.png", [7]);
    const fileTiny = png("tiny.png", [7]);

    const result = await clipboardImageFiles({
      items: [leading, ...itemLarge, itemTiny].map((file) => item(file)),
      files: [...fileLarge, fileTiny],
    });
    expect(result.filter((file) => file.name === "tiny.png")).toEqual([fileTiny]);
    expect(result.filter((file) => file.name === "leading.png")).toHaveLength(1);
    for (let index = 1; index <= 3; index += 1) {
      expect(result.filter((file) => file.name === `large-${index}.png`)).toHaveLength(1);
    }
  });

  it("reconciles overlapping entries in order independently of draft attachment budget", async () => {
    const makeLarge = () =>
      [1, 2, 3].map((index) => {
        const file = png(`large-${index}.png`, [index]);
        Object.defineProperty(file, "size", { value: MAX_ATTACHMENT_BYTES });
        return file;
      });
    const itemLarge = makeLarge();
    const fileLarge = makeLarge();
    const leading = png("leading.png", [9]);
    Object.defineProperty(leading, "size", { value: 1024 * 1024 });
    const itemTiny = png("tiny.png", [7]);
    const fileTiny = png("tiny.png", [7]);

    const result = await clipboardImageFiles({
      items: [leading, ...itemLarge, itemTiny].map((file) => item(file)),
      files: [...fileLarge, fileTiny],
    });
    expect(result.map((file) => file.name)).toEqual([
      "leading.png",
      "large-1.png",
      "large-2.png",
      "large-3.png",
      "tiny.png",
    ]);
    expect(result).toEqual([leading, ...fileLarge, fileTiny]);

    // Applying normal validation on top of a draft that already has three
    // 6 MiB attachments accepts leading.png and tiny.png once each.
    const accepted: File[] = [];
    const budget = { count: 3, bytes: 3 * MAX_ATTACHMENT_BYTES };
    for (const file of result) {
      if (attachmentProblem(file, budget) === null) {
        accepted.push(file);
        budget.count += 1;
        budget.bytes += file.size;
      }
    }
    expect(accepted.map((file) => file.name)).toEqual(["leading.png", "tiny.png"]);
  });

  it("uses the complete item order when items cover every listed file", async () => {
    const a = png("same.png", [3, 4]);
    const b = png("same.png", [5, 6]);
    const items = [item(a), item(b)];
    const partialFiles = await clipboardImageFiles({ items, files: [b] });
    expect(partialFiles).toEqual([a, b]);
    expect(partialFiles[0]).toBe(a);
    expect(partialFiles[1]).toBe(b);

    // A fresh File wrapper for B matches B's bytes, not the same-looking A.
    const bWrapper = png("same.png", [5, 6]);
    const wrappedFiles = await clipboardImageFiles({
      items,
      files: [bWrapper],
    });
    expect(wrappedFiles).toEqual([a, bWrapper]);
  });

  it("does not treat inherited object keys as image extensions", async () => {
    for (const name of ["sample.constructor", "sample.toString", "sample.__proto__"]) {
      const file = fileOf([1, 2, 3], name, "");
      expect(await clipboardImageFiles({ files: [file] })).toEqual([]);
      const octet = fileOf([1, 2, 3], name, "application/octet-stream");
      expect(await clipboardImageFiles({ files: [octet] })).toEqual([]);
    }
  });

  it("gives unnamed images numbered fallback names that match their MIME type", async () => {
    const pngBytes = Uint8Array.from([10, 20, 30]);
    const jpegBytes = Uint8Array.from([40, 50]);
    const webpBytes = Uint8Array.from([60, 70, 80, 90]);
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => fileOf(pngBytes, "", "image/png") },
        { kind: "file", type: "image/jpeg", getAsFile: () => fileOf(jpegBytes, "   ", "image/jpeg") },
        { kind: "file", type: "image/webp", getAsFile: () => fileOf(webpBytes, "", "image/webp") },
      ],
    });
    expect(result.map((file) => file.name)).toEqual([
      "pasted-image-1.png",
      "pasted-image-2.jpg",
      "pasted-image-3.webp",
    ]);
    expect(result.map((file) => file.type)).toEqual(["image/png", "image/jpeg", "image/webp"]);
    expect(result.map((file) => file.size)).toEqual([3, 2, 4]);
    expect(new Uint8Array(await result[0]!.arrayBuffer())).toEqual(pngBytes);
    expect(new Uint8Array(await result[1]!.arrayBuffer())).toEqual(jpegBytes);
  });

  it("uses the item MIME hint when the File has no type, without renaming named files", async () => {
    const hintOnly = await clipboardImageFiles({
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => fileOf([1, 2, 3], "", ""),
        },
      ],
    });
    expect(hintOnly).toHaveLength(1);
    expect(hintOnly[0]).toMatchObject({ name: "pasted-image-1.png", type: "image/png", size: 3 });

    const named = await clipboardImageFiles({
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => fileOf([1, 2, 3], "blob", ""),
        },
      ],
    });
    expect(named).toHaveLength(1);
    expect(named[0]).toMatchObject({ name: "blob", type: "image/png", size: 3 });
  });

  it("infers image MIME from the file name when the clipboard omits it", async () => {
    const webp = fileOf([1, 2, 3], "photo.webp", "");
    const bitmap = fileOf([4, 5], "scan.bmp", "");
    const result = await clipboardImageFiles({ files: [webp, bitmap] });
    expect(result.map((file) => [file.name, file.type])).toEqual([
      ["photo.webp", "image/webp"],
      ["scan.bmp", "image/bmp"],
    ]);

    // Generic octet-stream wrappers of an image file still count as images.
    const octet = fileOf([6, 7, 8], "screenshot.png", "application/octet-stream");
    const [normalized] = await clipboardImageFiles({ files: [octet] });
    expect(normalized).toMatchObject({ name: "screenshot.png", type: "image/png", size: 3 });
  });

  it("passes unsupported image types through so the attachment validator can report them", async () => {
    const svg = fileOf([1], "diagram.svg", "image/svg+xml");
    const bitmap = fileOf([2, 3], "scan.bmp", "");
    const unnamed = fileOf([4, 5, 6], "", "image/bmp");
    const result = await clipboardImageFiles({ files: [svg, bitmap], items: undefined });
    expect(result.map((file) => [file.name, file.type])).toEqual([
      ["diagram.svg", "image/svg+xml"],
      ["scan.bmp", "image/bmp"],
    ]);
    const [named] = await clipboardImageFiles({
      items: [{ kind: "file", type: "image/bmp", getAsFile: () => unnamed }],
    });
    expect(named).toMatchObject({ name: "pasted-image-1.bmp", type: "image/bmp", size: 3 });
  });

  it("ignores null, missing or throwing getAsFile results and still reads files", async () => {
    const photo = png("fallback.png");
    const throwing = {
      kind: "file",
      type: "image/png",
      getAsFile: vi.fn(() => {
        throw new Error("clipboard unavailable");
      }),
    };
    const result = await clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png" },
        { kind: "file", type: "image/png", getAsFile: () => null },
        throwing,
      ],
      files: [photo],
    });
    expect(result).toEqual([photo]);
    expect(throwing.getAsFile).toHaveBeenCalledTimes(1);
    expect(
      await clipboardImageFiles({
        items: [{ kind: "file", type: "image/png", getAsFile: () => null }],
      }),
    ).toEqual([]);
  });
});
