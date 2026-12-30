/**
 * Image decoding and the restricted-terminal half-block `▀` thumbnail.
 *
 * `docs/adr/0003-image-fallback-card-strategy.md`: terminals without the Kitty graphics
 * protocol fall back to true-color `▀` rows — plain strings, so scrolling, viewport clipping
 * and overlays behave exactly like text and leave no ghost placements.
 *
 * The fit box is the corrected algorithm from the prototype notes §5.4: when the height cap
 * is reached, **shrink the columns** instead of stretching the source into the still-wide
 * grid (the prototype's portrait came out ~3.2x too wide).
 */

import { createRequire } from "node:module";

import { setImageTranscoder } from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

/** Terminal cell height / width used to convert a pixel aspect into a cell aspect. */
export const DEFAULT_CELL_ASPECT = 2.1;

export interface HalfBlockBox {
  readonly cols: number;
  readonly rows: number;
}

/**
 * Equidistant fit of a `wPx x hPx` image into a `maxCols x maxRows` cell box.
 *
 * Each row of a `▀` thumbnail carries **two** vertical samples (upper = foreground,
 * lower = background), so `rows * cellAspect` is the display height measured in cell widths.
 */
export function fitHalfBlockBox(
  widthPx: number,
  heightPx: number,
  maxCols: number,
  maxRows: number,
  cellAspect = DEFAULT_CELL_ASPECT,
): HalfBlockBox {
  const colsCap = Math.max(1, Math.floor(maxCols));
  const rowsCap = Math.max(1, Math.floor(maxRows));
  const aspect =
    widthPx > 0 && heightPx > 0 && Number.isFinite(widthPx) && Number.isFinite(heightPx)
      ? widthPx / heightPx
      : 1;

  // Start from the column cap, limited by the source's own resolution (≈8px per cell) so a
  // tiny image is not blown up into a blocky grid.
  const naturalCols = Math.round(widthPx / 8);
  let cols = Math.max(1, Math.min(colsCap, naturalCols > 0 ? naturalCols : 1));
  let rows = Math.max(1, Math.round(cols / aspect / cellAspect));

  if (rows > rowsCap) {
    // Height-capped: keep the rows budget and derive the width from it so the aspect holds.
    rows = rowsCap;
    cols = Math.max(1, Math.min(colsCap, Math.round(rows * cellAspect * aspect)));
    rows = Math.max(1, Math.min(rowsCap, Math.round(cols / aspect / cellAspect)));
  }

  return { cols, rows };
}

export interface HalfBlockThumbnail {
  /** One string per row: each exactly `cols` cells, SGR-reset at the end. */
  readonly lines: readonly string[];
  readonly cols: number;
  readonly rows: number;
  readonly widthPx: number;
  readonly heightPx: number;
}

export interface HalfBlockOptions {
  readonly maxCols: number;
  readonly maxRows: number;
  readonly cellAspect?: number;
}

/**
 * Decode a PNG and render it as `▀` rows (`▀` = upper half block).
 *
 * Foreground = the upper half of the cell, background = the lower half, both the box average
 * of their source region. Alpha is deliberately ignored: transparent pixels sample as their
 * raw RGB, which matches the prototype and keeps the row free of background guessing.
 * Returns `null` when the bytes are not a decodable PNG.
 */
export function renderHalfBlockThumbnail(bytes: Uint8Array, options: HalfBlockOptions): HalfBlockThumbnail | null {
  let png: PNG;
  try {
    png = PNG.sync.read(Buffer.from(bytes));
  } catch {
    return null;
  }

  const { width: widthPx, height: heightPx, data } = png;
  if (widthPx < 1 || heightPx < 1) return null;

  const { cols, rows } = fitHalfBlockBox(widthPx, heightPx, options.maxCols, options.maxRows, options.cellAspect);
  const lines: string[] = [];

  for (let row = 0; row < rows; row++) {
    let line = "";
    // Upper/lower sample bands for this cell row, in source pixels.
    const upperTop = (row * heightPx) / rows;
    const middle = ((row + 0.5) * heightPx) / rows;
    const lowerBottom = ((row + 1) * heightPx) / rows;

    for (let col = 0; col < cols; col++) {
      const left = (col * widthPx) / cols;
      const right = ((col + 1) * widthPx) / cols;
      const [ur, ug, ub] = sampleRegion(data, widthPx, heightPx, left, upperTop, right, middle);
      const [lr, lg, lb] = sampleRegion(data, widthPx, heightPx, left, middle, right, lowerBottom);
      line += `\x1b[38;2;${String(ur)};${String(ug)};${String(ub)}m\x1b[48;2;${String(lr)};${String(lg)};${String(lb)}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }

  return { lines, cols, rows, widthPx, heightPx };
}

type Rgb = [number, number, number];

/** Cheap box average over a region, at most 4x4 samples regardless of source resolution. */
function sampleRegion(
  data: Buffer,
  widthPx: number,
  heightPx: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): Rgb {
  const startX = Math.max(0, Math.floor(x0));
  const endX = Math.min(widthPx, Math.ceil(x1));
  const startY = Math.max(0, Math.floor(y0));
  const endY = Math.min(heightPx, Math.ceil(y1));
  const strideX = Math.max(1, Math.floor((endX - startX) / 4));
  const strideY = Math.max(1, Math.floor((endY - startY) / 4));

  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = startY; y < endY; y += strideY) {
    for (let x = startX; x < endX; x += strideX) {
      const index = (y * widthPx + x) * 4;
      r += data[index] ?? 0;
      g += data[index + 1] ?? 0;
      b += data[index + 2] ?? 0;
      count++;
    }
  }

  if (count === 0) return [0, 0, 0];
  return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
}

// ── photon PNG transcoder ─────────────────────────────────────────────────────

type PhotonModule = typeof import("@silvia-odwyer/photon-node");

let photonModule: PhotonModule | null | undefined;

/**
 * Loads the wasm-backed photon package lazily, through `createRequire`: it is a native-ish
 * optional dependency whose import must not run at module load, and a missing build degrades
 * only non-PNG images instead of breaking the UI.
 */
function loadPhoton(): PhotonModule | null {
  if (photonModule !== undefined) return photonModule;
  try {
    const require = createRequire(import.meta.url);
    photonModule = require("@silvia-odwyer/photon-node") as PhotonModule;
  } catch {
    photonModule = null;
  }
  return photonModule;
}

/**
 * `setImageTranscoder` implementation: Kitty accepts only PNG, so a non-PNG base64 payload is
 * decoded and re-encoded through photon. Failures return `null` (pi-tui falls back to text);
 * this function never throws.
 */
export function transcodeToPngBase64(base64Data: string, mimeType: string): string | null {
  if (mimeType === "image/png") return base64Data;
  const photon = loadPhoton();
  if (photon === null) return null;

  let image: InstanceType<PhotonModule["PhotonImage"]> | undefined;
  try {
    image = photon.PhotonImage.new_from_byteslice(Buffer.from(base64Data, "base64"));
    return Buffer.from(image.get_bytes()).toString("base64");
  } catch {
    return null;
  } finally {
    image?.free();
  }
}

let transcoderRegistered = false;

/** Registers the photon transcoder with pi-tui once. Returns whether photon is available. */
export function registerImageTranscoder(): boolean {
  if (transcoderRegistered) return true;
  if (loadPhoton() === null) return false;
  setImageTranscoder(transcodeToPngBase64);
  transcoderRegistered = true;
  return true;
}