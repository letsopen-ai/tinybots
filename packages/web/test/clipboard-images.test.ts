import { describe, expect, it, vi } from "vitest";
import { clipboardImageFiles } from "../src/lib/clipboard-images";

function fileOf(bytes: number[] | Uint8Array, name: string, type: string): File {
  return new File([Uint8Array.from(bytes)], name, { type });
}

function png(name = "image.png", bytes: number[] = [1, 2, 3]): File {
  return fileOf(bytes, name, "image/png");
}

describe("clipboardImageFiles", () => {
  it("returns nothing for missing, empty or text-only clipboard data", () => {
    expect(clipboardImageFiles(null)).toEqual([]);
    expect(clipboardImageFiles(undefined)).toEqual([]);
    expect(clipboardImageFiles({})).toEqual([]);
    expect(clipboardImageFiles({ files: [], items: [] })).toEqual([]);
    expect(
      clipboardImageFiles({
        files: [],
        items: [{ kind: "string", type: "text/plain", getAsFile: () => png() }],
      }),
    ).toEqual([]);
  });

  it("reads images from items when files is empty, ignoring string items", () => {
    const photo = png("items.png");
    const getAsFile = vi.fn(() => photo);
    const stringGetAsFile = vi.fn(() => png("should-not-be-read.png"));
    const result = clipboardImageFiles({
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

  it("falls back to clipboardData.files when items are missing or empty", () => {
    const photo = png("files.png");
    expect(clipboardImageFiles({ files: [photo] })).toEqual([photo]);
    expect(clipboardImageFiles({ files: [photo], items: [] })).toEqual([photo]);
    const result = clipboardImageFiles({ files: [photo] });
    expect(result[0]).toBe(photo);
  });

  it("keeps only image files, in clipboard order", () => {
    const pdf = fileOf([1], "report.pdf", "application/pdf");
    const notes = fileOf([2], "notes.txt", "text/plain");
    const unknown = fileOf([3], "archive.bin", "");
    const first = png("first.png");
    const second = fileOf([4, 5], "second.webp", "image/webp");
    const result = clipboardImageFiles({
      files: [pdf, first, notes, unknown, second],
    });
    expect(result.map((file) => file.name)).toEqual(["first.png", "second.webp"]);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
  });

  it("keeps multiple images from one source even when their metadata matches", () => {
    const one = png("shot.png", [1, 2]);
    const two = png("shot.png", [1, 2]);
    const result = clipboardImageFiles({ files: [one, two] });
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(one);
    expect(result[1]).toBe(two);
  });

  it("includes an image only once when items and files both describe it", () => {
    const sameObject = png("same.png");
    expect(
      clipboardImageFiles({
        items: [{ kind: "file", type: "image/png", getAsFile: () => sameObject }],
        files: [sameObject],
      }),
    ).toEqual([sameObject]);

    // Some browsers hand back a fresh File wrapper for the same clipboard item.
    const fromItems = png("equivalent.png", [7, 8, 9]);
    const fromFiles = png("equivalent.png", [7, 8, 9]);
    const equivalent = clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => fromItems }],
      files: [fromFiles],
    });
    expect(equivalent).toEqual([fromItems]);
  });

  it("keeps every files image when items only exposes one of two same-looking images", () => {
    const first = png("shot.png", [1, 2]);
    const second = png("shot.png", [1, 2]);
    const firstReadable = clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => first }],
      files: [first, second],
    });
    expect(firstReadable).toEqual([first, second]);
    expect(firstReadable[0]).toBe(first);
    expect(firstReadable[1]).toBe(second);

    // Items can expose only the second image while files still holds both, in
    // clipboard order; neither may be dropped or swapped.
    const a = png("same.png", [4, 5]);
    const b = png("same.png", [4, 5]);
    const secondReadable = clipboardImageFiles({
      items: [{ kind: "file", type: "image/png", getAsFile: () => b }],
      files: [a, b],
    });
    expect(secondReadable).toEqual([a, b]);
    expect(secondReadable[0]).toBe(a);
    expect(secondReadable[1]).toBe(b);

    // An image only readable through getAsFile() is appended, not lost.
    const listed = png("listed.png", [6]);
    const itemsOnly = png("items-only.png", [7, 8]);
    const mixed = clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => listed },
        { kind: "file", type: "image/png", getAsFile: () => itemsOnly },
      ],
      files: [listed],
    });
    expect(mixed).toEqual([listed, itemsOnly]);
  });

  it("preserves images when an unreadable item slot hides which file is listed", () => {
    const a = png("same.png", [1, 2]);
    const b = png("same.png", [1, 2]);
    const result = clipboardImageFiles({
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
    const listed = clipboardImageFiles({
      items: [
        { kind: "file", type: "image/png", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => b },
      ],
      files: [a, b],
    });
    expect(listed).toEqual([a, b]);
  });

  it("uses the complete item order when items cover every listed file", () => {
    const a = png("same.png", [3, 4]);
    const b = png("same.png", [3, 4]);
    const items = [
      { kind: "file", type: "image/png", getAsFile: () => a },
      { kind: "file", type: "image/png", getAsFile: () => b },
    ];
    const partialFiles = clipboardImageFiles({ items, files: [b] });
    expect(partialFiles).toEqual([a, b]);
    expect(partialFiles[0]).toBe(a);
    expect(partialFiles[1]).toBe(b);

    // A fresh File wrapper for the same listed file still dedupes via metadata.
    const wrappedFiles = clipboardImageFiles({
      items,
      files: [png("same.png", [3, 4])],
    });
    expect(wrappedFiles).toEqual([a, b]);
  });

  it("does not treat inherited object keys as image extensions", () => {
    for (const name of ["sample.constructor", "sample.toString", "sample.__proto__"]) {
      const file = fileOf([1, 2, 3], name, "");
      expect(clipboardImageFiles({ files: [file] })).toEqual([]);
      const octet = fileOf([1, 2, 3], name, "application/octet-stream");
      expect(clipboardImageFiles({ files: [octet] })).toEqual([]);
    }
  });

  it("gives unnamed images numbered fallback names that match their MIME type", async () => {
    const pngBytes = Uint8Array.from([10, 20, 30]);
    const jpegBytes = Uint8Array.from([40, 50]);
    const webpBytes = Uint8Array.from([60, 70, 80, 90]);
    const result = clipboardImageFiles({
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

  it("uses the item MIME hint when the File has no type, without renaming named files", () => {
    const hintOnly = clipboardImageFiles({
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

    const named = clipboardImageFiles({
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

  it("infers image MIME from the file name when the clipboard omits it", () => {
    const webp = fileOf([1, 2, 3], "photo.webp", "");
    const bitmap = fileOf([4, 5], "scan.bmp", "");
    const result = clipboardImageFiles({ files: [webp, bitmap] });
    expect(result.map((file) => [file.name, file.type])).toEqual([
      ["photo.webp", "image/webp"],
      ["scan.bmp", "image/bmp"],
    ]);

    // Generic octet-stream wrappers of an image file still count as images.
    const octet = fileOf([6, 7, 8], "screenshot.png", "application/octet-stream");
    const [normalized] = clipboardImageFiles({ files: [octet] });
    expect(normalized).toMatchObject({ name: "screenshot.png", type: "image/png", size: 3 });
  });

  it("passes unsupported image types through so the attachment validator can report them", () => {
    const svg = fileOf([1], "diagram.svg", "image/svg+xml");
    const bitmap = fileOf([2, 3], "scan.bmp", "");
    const unnamed = fileOf([4, 5, 6], "", "image/bmp");
    const result = clipboardImageFiles({ files: [svg, bitmap], items: undefined });
    expect(result.map((file) => [file.name, file.type])).toEqual([
      ["diagram.svg", "image/svg+xml"],
      ["scan.bmp", "image/bmp"],
    ]);
    const [named] = clipboardImageFiles({
      items: [{ kind: "file", type: "image/bmp", getAsFile: () => unnamed }],
    });
    expect(named).toMatchObject({ name: "pasted-image-1.bmp", type: "image/bmp", size: 3 });
  });

  it("ignores null, missing or throwing getAsFile results and still reads files", () => {
    const photo = png("fallback.png");
    const throwing = {
      kind: "file",
      type: "image/png",
      getAsFile: vi.fn(() => {
        throw new Error("clipboard unavailable");
      }),
    };
    const result = clipboardImageFiles({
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
      clipboardImageFiles({ items: [{ kind: "file", type: "image/png", getAsFile: () => null }] }),
    ).toEqual([]);
  });
});
