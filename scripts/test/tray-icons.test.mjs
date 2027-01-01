import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TRAY = path.join(ROOT, "crates/tinybots-node/icons/tray");
const STATES = ["not-paired", "offline", "online", "working", "paused"];
const ASSETS = [
  ["macos-light", 44],
  ["macos-dark", 44],
  ["solid", 32],
];
const WORKING_DIM_ASSETS = [
  ["macos-light", 44],
  ["macos-dark", 44],
  ["solid", 32],
];

function readPngHeader(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(
    bytes.subarray(0, 8).toString("hex"),
    "89504e470d0a1a0a",
    `${path.basename(file)} is a PNG`,
  );
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  assert.equal(bitDepth, 8, `${path.basename(file)} is 8-bit`);
  assert.equal(colorType, 6, `${path.basename(file)} is RGBA`);
  return { width, height };
}

test("every tray state has the committed macOS and Windows/Linux PNG sizes", () => {
  for (const state of STATES) {
    for (const [kind, size] of ASSETS) {
      const file = path.join(TRAY, `${kind}-${state}-${size}.png`);
      const { width, height } = readPngHeader(file);
      assert.equal(width, size, `${path.basename(file)} width`);
      assert.equal(height, size, `${path.basename(file)} height`);
    }
  }
  for (const [kind, size] of WORKING_DIM_ASSETS) {
    const file = path.join(TRAY, `${kind}-working-dim-${size}.png`);
    const { width, height } = readPngHeader(file);
    assert.equal(width, size, `${path.basename(file)} width`);
    assert.equal(height, size, `${path.basename(file)} height`);
  }
});

test("the hand-tuned SVG masters match the raster sizes", () => {
  const files = [];
  for (const state of STATES) {
    for (const [kind] of ASSETS) files.push([kind, state]);
  }
  for (const [kind] of WORKING_DIM_ASSETS) files.push([kind, "working-dim"]);
  for (const [kind, state] of files) {
    const file = path.join(TRAY, "svg", `${kind}-${state}.svg`);
    const svg = fs.readFileSync(file, "utf8");
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /width="44" height="44" viewBox="0 0 44 44"/);
    // The macOS masters cut the plush eyes out as negative space and reserve
    // a gap around the tiny coloured state badge.
    if (kind.startsWith("macos-")) {
      assert.match(svg, /<mask id="eyes"/);
      assert.match(svg, /<mask id="badgeGap"/);
    }
  }
});
