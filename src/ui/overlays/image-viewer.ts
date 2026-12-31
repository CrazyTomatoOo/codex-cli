import {
  Image as NativeImage,
  getCapabilities,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type ImageTheme,
} from "@earendil-works/pi-tui";

import { formatByteSize } from "../../backend/output-buffer.js";
import { registerImageTranscoder, renderHalfBlockThumbnail, transcodeToPngBase64 } from "../../render/image-codec.js";
import type { Theme } from "../../render/palette.js";
import type { ImageViewerSource } from "../cards/image.js";
import { isSafeLocalPath } from "../open-external.js";

/**
 * The large image overlay opened by clicking an inline image.
 *
 * It owns the whole height it asks for: caption row, image content, hint row. Kitty terminals
 * get a big native `Image`; restricted terminals get a half-block view that is substantially
 * larger than the inline 14-row budget. Closing is the TUI's job: the alt screen re-draws the
 * underlying inline placement after the overlay's lines are gone (no ghosting).
 */

export interface ImageViewerOverlayOptions {
  readonly source: ImageViewerSource;
  readonly theme: Theme;
  /** Total overlay rows, caption and hint included. */
  readonly height: number;
  readonly onClose?: () => void;
  readonly openOriginal?: (path: string) => void;
  readonly forceFallback?: boolean;
}

const IMAGE_THEME: ImageTheme = { fallbackColor: (text: string) => text };
const MIN_WIDTH = 20;

export class ImageViewerOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly source: ImageViewerSource;
  private readonly theme: Theme;
  private readonly height: number;
  private readonly onCloseCallback: () => void;
  private readonly openOriginalCallback: ((path: string) => void) | undefined;
  private readonly forceFallback: boolean;

  private cache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  private kitty: { readonly key: string; readonly image: NativeImage } | undefined;
  private pngBase64: string | null | undefined;

  constructor(options: ImageViewerOverlayOptions) {
    registerImageTranscoder();
    this.source = options.source;
    this.theme = options.theme;
    this.height = Math.max(3, Math.floor(options.height));
    this.onCloseCallback = options.onClose ?? (() => {});
    this.openOriginalCallback = options.openOriginal;
    this.forceFallback = options.forceFallback ?? false;
  }

  invalidate(): void {
    this.cache = undefined;
    this.kitty?.image.invalidate();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.onCloseCallback();
      return;
    }
    if (matchesKey(data, "o")) {
      this.openOriginal();
      return;
    }
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const key = [
      effectiveWidth,
      this.height,
      this.source.base64Data.length,
      this.source.mimeType,
      getCapabilities().images ?? "none",
      this.forceFallback ? 1 : 0,
    ].join("|");
    if (this.cache?.key === key) return this.cache.lines;

    const lines = this.build(effectiveWidth);
    this.cache = { key, lines };
    return lines;
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  private build(width: number): readonly string[] {
    const contentRows = Math.max(1, this.height - 2);
    const caption = this.pad(this.caption(width), width);
    const hint = this.pad(this.hint(width), width);

    if (width < MIN_WIDTH) {
      return this.fill([caption, ...this.textRows(width, "可用宽不足，无法绘制缩略图")], hint, width);
    }
    if (!this.forceFallback && getCapabilities().images === "kitty") {
      return this.fill([caption, ...this.kittyRows(width, contentRows)], hint, width);
    }
    return this.fill([caption, ...this.halfBlockRows(width, contentRows)], hint, width);
  }

  private kittyRows(width: number, contentRows: number): readonly string[] {
    const image = this.kittyImage(width, contentRows);
    if (image === null) return this.textRows(width, "无法渲染原生图片");
    const rows = image.render(width);
    return rows.length > contentRows ? rows.slice(0, contentRows) : rows;
  }

  private halfBlockRows(width: number, contentRows: number): readonly string[] {
    const png = this.pngBase64Data();
    if (png === null) return this.textRows(width, "无法解码为 PNG 缩略图");
    const thumbnail = renderHalfBlockThumbnail(Buffer.from(png, "base64"), {
      maxCols: Math.max(1, width - 2),
      maxRows: contentRows,
    });
    if (thumbnail === null) return this.textRows(width, "无法解码为 PNG 缩略图");
    return thumbnail.lines.map((line) => this.pad(line, width));
  }

  private textRows(width: number, reason: string): readonly string[] {
    const details = [
      `${String(this.source.widthPx)}×${String(this.source.heightPx)}`,
      (this.source.mimeType.split("/")[1] ?? this.source.mimeType).toUpperCase(),
      this.source.byteSize === null ? "" : formatByteSize(this.source.byteSize),
    ]
      .filter((part) => part !== "")
      .join(" · ");
    const rows = [this.pad(`  ${this.theme.muted(details)}`, width)];
    if (this.source.path !== null) rows.push(this.pad(`  ${this.source.path}`, width));
    rows.push(this.pad(`  ${this.theme.muted(`原因：${reason}`)}`, width));
    return rows;
  }

  private kittyImage(width: number, contentRows: number): NativeImage | null {
    const maxWidthCells = Math.max(1, width - 2);
    const key = `${String(maxWidthCells)}x${String(contentRows)}`;
    if (this.kitty?.key === key) return this.kitty.image;
    const image = new NativeImage(this.source.base64Data, this.source.mimeType, IMAGE_THEME, {
      maxWidthCells,
      maxHeightCells: contentRows,
      filename: this.source.filename,
    });
    this.kitty = { key, image };
    return image;
  }

  private pngBase64Data(): string | null {
    if (this.pngBase64 !== undefined) return this.pngBase64;
    this.pngBase64 =
      this.source.mimeType === "image/png"
        ? this.source.base64Data
        : transcodeToPngBase64(this.source.base64Data, this.source.mimeType);
    return this.pngBase64;
  }

  private caption(width: number): string {
    const details = [
      `${String(this.source.widthPx)}×${String(this.source.heightPx)}`,
      (this.source.mimeType.split("/")[1] ?? this.source.mimeType).toUpperCase(),
      this.source.byteSize === null ? "" : formatByteSize(this.source.byteSize),
    ]
      .filter((part) => part !== "")
      .join(" · ");
    return truncateToWidth(
      `${this.theme.accent("▣")} ${this.theme.heading(this.source.filename)}  ${this.theme.muted(details)}`,
      width,
      "…",
      true,
    );
  }

  private hint(width: number): string {
    const parts = ["q/Esc 关闭"];
    if (this.canOpenOriginal()) parts.push("o 打开原图");
    return truncateToWidth(this.theme.muted(parts.join(" · ")), width, "…", true);
  }

  private canOpenOriginal(): boolean {
    return (
      this.source.path !== null && isSafeLocalPath(this.source.path) && this.openOriginalCallback !== undefined
    );
  }

  private openOriginal(): void {
    if (!this.canOpenOriginal()) return;
    const path = this.source.path;
    if (path !== null) this.openOriginalCallback?.(path);
  }

  /** Pads the content to exactly the overlay height and width. */
  private fill(head: readonly string[], tail: string, width: number): readonly string[] {
    const lines = [...head.slice(0, this.height - 1)];
    while (lines.length < this.height - 1) lines.push(" ".repeat(width));
    lines.push(tail);
    return lines;
  }

  private pad(line: string, width: number): string {
    return truncateToWidth(line, width, "…", true);
  }
}