import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import { fitHalfBlockBox } from "../src/render/image-codec.js";

/** True aspect ratio of the displayed box: columns / (rows * cellAspect). */
function displayAspect(cols: number, rows: number, cellAspect = 2.1): number {
  return cols / (rows * cellAspect);
}

function assertAspectPreserved(widthPx: number, heightPx: number, cols: number, rows: number): void {
  const expected = widthPx / heightPx;
  const actual = displayAspect(cols, rows);
  const error = Math.abs(actual - expected) / expected;
  assert.ok(
    error < 0.08,
    `${widthPx}x${heightPx} fit ${cols}x${rows}: display aspect ${actual.toFixed(3)} vs ${expected.toFixed(3)} (${(error * 100).toFixed(1)}% off)`,
  );
}

describe("fitHalfBlockBox", () => {
  it("shrinks the width instead of stretching a portrait when the height cap is hit", () => {
    // 480x960 portrait, the prototype's worst case: at 18 rows it used to stay 60 cols wide
    // (~3.2x too wide). The corrected fit-box must reduce columns.
    const box = fitHalfBlockBox(480, 960, 120, 18);

    assert.equal(box.rows, 18, "uses the full height budget");
    assert.ok(box.cols < 60, `portrait must not stay 60 columns wide, got ${box.cols}`);
    assert.ok(box.cols <= 120);
    assertAspectPreserved(480, 960, box.cols, box.rows);
  });

  it("keeps the aspect of a wide image at the height cap", () => {
    const box = fitHalfBlockBox(960, 540, 120, 18);

    assert.equal(box.rows, 18);
    assert.ok(box.cols <= 120);
    assertAspectPreserved(960, 540, box.cols, box.rows);
  });

  it("does not upscale past the column cap when the image is wide and short", () => {
    const box = fitHalfBlockBox(1600, 420, 56, 14);

    assert.ok(box.cols <= 56);
    assert.ok(box.rows <= 14);
    assertAspectPreserved(1600, 420, box.cols, box.rows);
  });

  it("never exceeds the requested box, even for degenerate inputs", () => {
    for (const [w, h, maxCols, maxRows] of [
      [1, 1, 1, 1],
      [1, 4000, 20, 5],
      [4000, 1, 20, 5],
      [480, 960, 1, 1],
      [0, 0, 8, 8],
    ] as const) {
      const box = fitHalfBlockBox(w, h, maxCols, maxRows);
      assert.ok(box.cols >= 1 && box.cols <= Math.max(1, maxCols), `${w}x${h}: cols ${box.cols}`);
      assert.ok(box.rows >= 1 && box.rows <= Math.max(1, maxRows), `${w}x${h}: rows ${box.rows}`);
    }
  });
});

describe("half-block thumbnail width and sampling", () => {
  it("emits uniform rows with exactly the fitted width", async () => {
    const { renderHalfBlockThumbnail } = await import("../src/render/image-codec.js");
    const png = new PNG({ width: 64, height: 64 });
    png.data.fill(200);
    const result = renderHalfBlockThumbnail(PNG.sync.write(png), { maxCols: 40, maxRows: 14 });
    if (result === null) throw new Error("thumbnail decode failed");

    assert.ok(result.lines.length > 0);
    const first = result.cols;
    assert.equal(result.lines.length, result.rows);
    for (const line of result.lines) {
      assert.equal(visibleWidth(line), first, `visibleWidth must equal the fitted width ${first}`);
      assert.ok(line.endsWith("\x1b[0m"), "each row ends with SGR reset");
    }
  });

  it("paints the upper half as foreground and the lower half as background", async () => {
    const { renderHalfBlockThumbnail } = await import("../src/render/image-codec.js");
    const png = new PNG({ width: 4, height: 4 });
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const index = (y * 4 + x) * 4;
        const top = y < 2;
        png.data[index] = top ? 255 : 0;
        png.data[index + 1] = 0;
        png.data[index + 2] = top ? 0 : 255;
        png.data[index + 3] = 255;
      }
    }

    const result = renderHalfBlockThumbnail(PNG.sync.write(png), { maxCols: 4, maxRows: 1 });
    if (result === null) throw new Error("thumbnail decode failed");

    assert.equal(result.rows, 1);
    assert.equal(result.lines.length, 1);
    assert.match(result.lines[0], /\x1b\[38;2;255;0;0m\x1b\[48;2;0;0;255m▀/, "red over blue");
    assert.ok(result.lines[0].endsWith("\x1b[0m"), "each row resets SGR");
    assert.equal(stripAnsi(result.lines[0]).length, result.cols);
  });

  it("keeps a portrait thumbnail narrow instead of stretching it to the column cap", async () => {
    const { renderHalfBlockThumbnail } = await import("../src/render/image-codec.js");
    const png = new PNG({ width: 480, height: 960 });
    png.data.fill(150);

    const result = renderHalfBlockThumbnail(PNG.sync.write(png), { maxCols: 120, maxRows: 14 });

    if (result === null) throw new Error("decode failed");
    assert.ok(result.cols < 60, `portrait stays narrow, got ${result.cols}`);
    assert.equal(result.rows, 14);
    for (const line of result.lines) assert.equal(visibleWidth(line), result.cols);
    assertAspectPreserved(480, 960, result.cols, result.rows);
  });

  it("renders a wide image at the height cap with a constant row width", async () => {
    const { renderHalfBlockThumbnail } = await import("../src/render/image-codec.js");
    const png = new PNG({ width: 960, height: 540 });
    png.data.fill(120);

    const result = renderHalfBlockThumbnail(PNG.sync.write(png), { maxCols: 120, maxRows: 14 });

    if (result === null) throw new Error("decode failed");
    assert.equal(result.rows, 14);
    assert.ok(result.cols <= 120);
    assert.equal(new Set(result.lines.map((line) => visibleWidth(line))).size, 1);
    assertAspectPreserved(960, 540, result.cols, result.rows);
  });

  it("returns null instead of throwing for bytes that are not a PNG", async () => {
    const { renderHalfBlockThumbnail } = await import("../src/render/image-codec.js");
    assert.equal(renderHalfBlockThumbnail(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { maxCols: 10, maxRows: 4 }), null);
  });
});

describe("photon PNG transcoding", () => {
  it("passes PNG data through untouched", async () => {
    const { transcodeToPngBase64 } = await import("../src/render/image-codec.js");
    const png = new PNG({ width: 2, height: 2 });
    png.data.fill(42);
    const base64 = PNG.sync.write(png).toString("base64");

    assert.equal(transcodeToPngBase64(base64, "image/png"), base64);
  });

  it("converts a JPEG to PNG via photon while keeping the pixel dimensions", async () => {
    const { transcodeToPngBase64 } = await import("../src/render/image-codec.js");
    const jpeg = readFileSync(new URL("./fixtures/sample.jpg", import.meta.url));
    const pngBase64 = transcodeToPngBase64(jpeg.toString("base64"), "image/jpeg");

    assert.ok(pngBase64, "JPEG is transcoded");
    const pngBytes = Buffer.from(pngBase64, "base64");
    assert.equal(pngBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
    const decoded = PNG.sync.read(pngBytes);
    assert.equal(decoded.width, 8);
    assert.equal(decoded.height, 6);
  });

  it("returns null when the payload cannot be decoded", async () => {
    const { transcodeToPngBase64 } = await import("../src/render/image-codec.js");
    assert.equal(transcodeToPngBase64(Buffer.from("not an image").toString("base64"), "image/jpeg"), null);
  });
});

/** Counts printable cells (everything outside SGR sequences). */
function stripAnsi(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, "");
}
