import { readFile } from "node:fs/promises";

import {
  Image as NativeImage,
  getCapabilities,
  getImageDimensions,
  hyperlink,
  truncateToWidth,
  visibleWidth,
  type Component,
  type ImageTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { formatByteSize } from "../../backend/output-buffer.js";
import { registerImageTranscoder, renderHalfBlockThumbnail, transcodeToPngBase64 } from "../../render/image-codec.js";
import { sniffImageMime } from "../../clipboard.js";
import { isSafeLocalPath } from "../open-external.js";
import type { CardContext, FullViewDocument } from "./base-card.js";

/**
 * Image card (`timeline-layout.md` §3 image row, ADR-0003).
 *
 * Three renderings, chosen per frame:
 * - Kitty terminals: pi-tui's native `Image` rows, no frame or per-line padding around them
 *   (the graphics sequence must stay untouched); the component is cached so the placement is
 *   stable across frames.
 * - Other terminals / forced restricted mode: true-color `▀` half-block thumbnail, ≤14 rows.
 * - Compact density or width < 40: a pure text information card with an OSC 8 `file://` link.
 *
 * The card is deliberately not a `BaseCard`: the Kitty requirement forbids a frame around the
 * image, while `BaseCard` owns the framed/rail container. It still implements the shared
 * searchable-text, plain-text and full-view interfaces.
 */

export type ImageSource =
  | {
      readonly kind: "inline";
      readonly data: string;
      readonly mimeType: string;
      readonly filename?: string;
    }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly name?: string;
      readonly mimeType?: string;
    };

export interface ImageViewerSource {
  readonly title: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly base64Data: string;
  readonly path: string | null;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly byteSize: number | null;
}

export interface ImageCardOptions {
  readonly id: string;
  readonly context: CardContext;
  readonly source: ImageSource;
  readonly widthPx?: number;
  readonly heightPx?: number;
  readonly byteSize?: number;
  /** User-forced restricted preview (config/test hook), even on Kitty terminals. */
  readonly forceFallback?: boolean;
  readonly openViewer?: (source: ImageViewerSource) => void;
  readonly openOriginal?: (path: string) => void;
}

const HALF_BLOCK_MAX_ROWS = 14;
const KITTY_STANDARD_MAX_COLUMNS = 64;
const KITTY_VERBOSE_MAX_COLUMNS = 96;
const THUMBNAIL_STANDARD_COLUMNS = 64;
const THUMBNAIL_VERBOSE_COLUMNS = 96;
const TEXT_FALLBACK_WIDTH = 40;
const MIN_TEXT_WIDTH = 12;

const IMAGE_THEME: ImageTheme = { fallbackColor: (text: string) => text };

interface Layout {
  readonly imageStartRow: number;
  readonly imageEndRow: number;
  readonly hintRow: number;
  readonly openStart: number;
  readonly openEnd: number;
}

export class ImageCard implements Component {
  readonly id: string;
  private readonly context: CardContext;
  private readonly openViewerCallback: ((source: ImageViewerSource) => void) | undefined;
  private readonly openOriginalCallback: ((path: string) => void) | undefined;
  private readonly forceFallback: boolean;
  private path: string | null;

  private base64Data: string | null = null;
  private mimeType: string;
  private filename: string;
  private widthPx: number;
  private heightPx: number;
  private byteSize: number | null;
  private loadState: "ready" | "loading" | "failed" = "ready";

  private contentVersion = 0;
  private cache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  private kittyCache: { readonly key: string; readonly image: NativeImage } | undefined;
  private thumbnailCache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  private pngBase64: string | null | undefined;
  private layout: Layout | undefined;
  private document: FullViewDocument | undefined;

  constructor(options: ImageCardOptions) {
    registerImageTranscoder();
    this.id = options.id;
    this.context = options.context;
    this.openViewerCallback = options.openViewer;
    this.openOriginalCallback = options.openOriginal;
    this.forceFallback = options.forceFallback ?? false;

    this.widthPx = options.widthPx ?? 0;
    this.heightPx = options.heightPx ?? 0;
    this.byteSize = options.byteSize ?? null;
    this.mimeType = "image/png";
    this.filename = "";
    this.path = null;
    this.applySource(options.source);
  }

  /**
   * Replaces the payload in place. Used when a re-sent tool result carries a new image at the
   * same index: the card keeps its document position instead of leaving the stale bytes (D5).
   */
  setSource(source: ImageSource): void {
    this.applySource(source);
    this.contentVersion += 1;
    this.cache = undefined;
    this.kittyCache = undefined;
    this.thumbnailCache = undefined;
    this.pngBase64 = undefined;
    this.layout = undefined;
    this.requestRender();
  }

  private applySource(source: ImageSource): void {
    if (source.kind === "inline") {
      this.base64Data = source.data;
      this.mimeType = source.mimeType;
      this.path = null;
      this.loadState = "ready";
      const dimensions = getImageDimensions(source.data, source.mimeType);
      if (dimensions !== null) {
        this.widthPx = dimensions.widthPx;
        this.heightPx = dimensions.heightPx;
      }
      this.byteSize = Buffer.byteLength(source.data, "base64");
      this.filename = source.filename ?? `image.${extensionFor(source.mimeType)}`;
      return;
    }
    this.base64Data = null;
    this.mimeType = source.mimeType ?? "image/png";
    this.path = source.path;
    this.filename = source.name ?? basenameOf(source.path);
    this.loadState = "loading";
    void this.loadFile(source.path);
  }

  // ── component contract ────────────────────────────────────────────────────

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const key = [
      effectiveWidth,
      this.contentVersion,
      this.context.density,
      this.context.cardStyle,
      this.context.themeVersion,
      getCapabilities().images ?? "none",
      this.forceFallback ? 1 : 0,
      this.context.viewportRows(),
    ].join("|");

    if (this.cache?.key === key) return this.cache.lines;
    const lines = this.build(effectiveWidth);
    this.cache = { key, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
    this.kittyCache?.image.invalidate();
  }

  /** Search/export metadata (`search-and-export.md`): path, name, type and dimensions. */
  getSearchableText(): string {
    return [this.filename, this.path ?? "", this.mimeType, `${String(this.widthPx)}×${String(this.heightPx)}`]
      .filter((part) => part !== "")
      .join(" ");
  }

  plainText(): string {
    const parts = [`▣ ${this.filename}`];
    if (this.path !== null) parts.push(this.path);
    const details = [
      `${String(this.widthPx)}×${String(this.heightPx)}`,
      formatLabel(this.mimeType),
      this.byteSize === null ? "" : formatByteSize(this.byteSize),
    ].filter((part) => part !== "");
    parts.push(details.join(" · "));
    parts.push(this.mimeType);
    return parts.join("\n");
  }

  fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: `图片 · ${this.filename}`,
      wrapDefault: true,
      lines: () => this.metadataLines(),
      plainText: () => this.plainText(),
    };
    return this.document;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const layout = this.layout;
    if (layout === undefined) return undefined;

    if (
      event.y === layout.hintRow &&
      event.x >= layout.openStart &&
      event.x <= layout.openEnd &&
      this.path !== null
    ) {
      this.openOriginal();
      return { handled: true };
    }

    if (event.y >= layout.imageStartRow && event.y <= layout.imageEndRow) {
      this.openViewer();
      return { handled: true };
    }
    return { handled: true };
  }

  // ── renderings ────────────────────────────────────────────────────────────

  private build(width: number): readonly string[] {
    const textReason = this.textReason(width);
    if (textReason !== null) return this.textLines(width, textReason);
    if (this.forceFallback || getCapabilities().images !== "kitty") return this.halfBlockLines(width);
    return this.kittyLines(width);
  }

  private textReason(width: number): string | null {
    // Density/width degradation is the user-visible reason; loading only explains a card
    // that has no bytes yet and will not be able to show a thumbnail.
    if (this.context.density === "compact") return "紧凑密度档";
    if (width < TEXT_FALLBACK_WIDTH) return `可用宽 ${String(width)} 列 < ${String(TEXT_FALLBACK_WIDTH)}`;
    if (this.loadState === "loading") return "正在读取图片…";
    if (this.loadState === "failed") return "无法读取该图片文件";
    if (this.base64Data === null) return "图片数据不可用";
    return null;
  }

  private textLines(width: number, reason: string): readonly string[] {
    const theme = this.context.theme;
    const fit = (line: string): string => truncateToWidth(line, width, "…", true);
    const lines: string[] = [];
    lines.push(fit(`${theme.accent("▣")} ${theme.heading(this.filename)}`));

    const details = [
      `${String(this.widthPx)}×${String(this.heightPx)}`,
      formatLabel(this.mimeType),
      this.byteSize === null ? "" : formatByteSize(this.byteSize),
    ]
      .filter((part) => part !== "")
      .join(" · ");
    if (details !== "") lines.push(fit(`  ${theme.muted(details)}`));

    if (this.path !== null) {
      const url = `file://${this.path}`;
      lines.push(fit(`  ${hyperlink(shortenHome(this.path), url)}`));
    }
    lines.push(fit(`  ${theme.muted(`原因：${reason}`)}`));

    this.layout = undefined;
    if (this.openable()) {
      const hint = this.hintLine(width);
      const row = lines.length;
      lines.push(hint.text);
      this.layout = {
        imageStartRow: -1,
        imageEndRow: -1,
        hintRow: row,
        openStart: hint.openStart,
        openEnd: hint.openEnd,
      };
    }

    return lines.length === 0 ? [fit("")] : lines;
  }

  private halfBlockLines(width: number): readonly string[] {
    const theme = this.context.theme;
    const caption = this.captionLine(width);
    const hint = this.hintLine(width);
    const thumbnail = this.thumbnail(width);

    if (thumbnail === null) {
      return [caption, truncateToWidth(`  ${theme.muted("无法解码为 PNG 缩略图")}`, width, "…", true), hint.text];
    }

    const rows = thumbnail.lines.map((line) => truncateToWidth(line, width, "", true));
    this.layout = {
      imageStartRow: 1,
      imageEndRow: rows.length,
      hintRow: rows.length + 1,
      openStart: hint.openStart,
      openEnd: hint.openEnd,
    };
    return [caption, ...rows, hint.text];
  }

  private kittyLines(width: number): readonly string[] {
    const image = this.kittyImage(width);
    const caption = this.captionLine(width);
    if (image === null) {
      return [caption, truncateToWidth(`  ${this.context.theme.muted("无法渲染原生图片")}`, width, "…", true)];
    }

    // Raw image rows: no border, no per-line prefix. The APC carries zero display width and
    // TuiAltScreen treats these rows as image anchors for placement/replacement itself.
    const rows = image.render(width);
    const hint = this.hintLine(width);
    this.layout = {
      imageStartRow: 1,
      imageEndRow: rows.length,
      hintRow: rows.length + 1,
      openStart: hint.openStart,
      openEnd: hint.openEnd,
    };
    return [caption, ...rows, hint.text];
  }

  // ── pieces ────────────────────────────────────────────────────────────────

  private captionLine(width: number): string {
    const theme = this.context.theme;
    const details = [
      `${String(this.widthPx)}×${String(this.heightPx)}`,
      formatLabel(this.mimeType),
      this.byteSize === null ? "" : formatByteSize(this.byteSize),
    ]
      .filter((part) => part !== "")
      .join(" · ");
    return truncateToWidth(
      `${theme.accent("▣")} ${theme.heading(this.filename)}${details === "" ? "" : `  ${theme.muted(details)}`}`,
      width,
      "…",
      true,
    );
  }

  private hintLine(width: number): { readonly text: string; readonly openStart: number; readonly openEnd: number } {
    const theme = this.context.theme;
    const lead = "▸ 点击放大";
    const action = "打开原图";
    const openable = this.openable();

    // Columns are computed on the plain text, then the same cells are styled; ANSI escapes
    // are zero-width, so the click region stays aligned.
    const openStart = openable ? visibleWidth(lead) + 2 : -1;
    const openEnd = openStart < 0 ? -1 : openStart + visibleWidth(action) - 1;
    const styled =
      openable
        ? `${theme.muted("▸")} ${theme.muted("点击放大")}  ${theme.accent(action)}`
        : `${theme.muted("▸")} ${theme.muted("点击放大")}`;
    return { text: truncateToWidth(styled, width, "…", true), openStart, openEnd };
  }

  private thumbnail(width: number): { readonly lines: readonly string[] } | null {
    const png = this.pngBase64Data();
    if (png === null) return null;
    const maxCols = Math.min(width, this.context.density === "verbose" ? THUMBNAIL_VERBOSE_COLUMNS : THUMBNAIL_STANDARD_COLUMNS);
    const key = `${String(maxCols)}x${String(HALF_BLOCK_MAX_ROWS)}`;
    if (this.thumbnailCache?.key === key) return { lines: this.thumbnailCache.lines };

    const thumbnail = renderHalfBlockThumbnail(Buffer.from(png, "base64"), {
      maxCols,
      maxRows: HALF_BLOCK_MAX_ROWS,
    });
    if (thumbnail === null) return null;
    this.thumbnailCache = { key, lines: thumbnail.lines };
    return { lines: thumbnail.lines };
  }

  private kittyImage(width: number): NativeImage | null {
    if (this.base64Data === null) return null;
    const target = this.context.density === "verbose" ? KITTY_VERBOSE_MAX_COLUMNS : KITTY_STANDARD_MAX_COLUMNS;
    const maxWidthCells = Math.max(1, Math.min(width - 2, target));
    // Strictly half the viewport (spec §3 image row): no minimum that could exceed it on a
    // very short terminal; `Image` itself clamps to at least one row.
    const maxHeightCells = Math.max(1, Math.floor(this.context.viewportRows() * 0.5));
    const key = `${String(maxWidthCells)}x${String(maxHeightCells)}`;
    if (this.kittyCache?.key === key) return this.kittyCache.image;

    const image = new NativeImage(this.base64Data, this.mimeType, IMAGE_THEME, {
      maxWidthCells,
      maxHeightCells,
      filename: this.filename,
    });
    this.kittyCache = { key, image };
    return image;
  }

  /** PNG bytes for the half-block decoder; non-PNG payloads go through photon once. */
  private pngBase64Data(): string | null {
    if (this.pngBase64 !== undefined) return this.pngBase64;
    if (this.base64Data === null) {
      this.pngBase64 = null;
      return null;
    }
    this.pngBase64 =
      this.mimeType === "image/png" ? this.base64Data : transcodeToPngBase64(this.base64Data, this.mimeType);
    return this.pngBase64;
  }

  private metadataLines(): readonly string[] {
    const rows = [`文件名：${this.filename}`];
    if (this.path !== null) rows.push(`路径：${this.path}`);
    rows.push(`类型：${this.mimeType}（${formatLabel(this.mimeType)}）`);
    rows.push(`尺寸：${String(this.widthPx)}×${String(this.heightPx)} 像素`);
    if (this.byteSize !== null) rows.push(`大小：${formatByteSize(this.byteSize)}`);
    return rows;
  }

  // ── loading & actions ─────────────────────────────────────────────────────

  private async loadFile(path: string): Promise<void> {
    try {
      const bytes = await readFile(path);
      if (bytes.length === 0) throw new Error("empty file");
      this.base64Data = bytes.toString("base64");
      this.mimeType = this.mimeType === "image/png" ? (sniffImageMime(bytes) ?? this.mimeType) : this.mimeType;
      const dimensions = getImageDimensions(this.base64Data, this.mimeType);
      if (dimensions !== null) {
        this.widthPx = dimensions.widthPx;
        this.heightPx = dimensions.heightPx;
      }
      this.byteSize ??= bytes.length;
      this.loadState = "ready";
    } catch {
      this.loadState = "failed";
    }
    this.contentVersion += 1;
    this.cache = undefined;
    this.requestRender();
  }

  private openable(): boolean {
    return this.path !== null && isSafeLocalPath(this.path) && this.openOriginalCallback !== undefined;
  }

  private openOriginal(): void {
    if (this.path === null || !isSafeLocalPath(this.path) || this.openOriginalCallback === undefined) return;
    this.openOriginalCallback(this.path);
  }

  private openViewer(): void {
    if (this.base64Data === null || this.openViewerCallback === undefined) return;
    this.openViewerCallback({
      title: `图片 · ${this.filename}`,
      filename: this.filename,
      mimeType: this.mimeType,
      base64Data: this.base64Data,
      path: this.path,
      widthPx: this.widthPx,
      heightPx: this.heightPx,
      byteSize: this.byteSize,
    });
  }

  private requestRender(): void {
    this.context.requestRender();
  }
}

function formatLabel(mimeType: string): string {
  const subtype = mimeType.split("/")[1] ?? mimeType;
  return subtype.toUpperCase();
}

function extensionFor(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "png";
  }
}

function basenameOf(path: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index >= 0 ? path.slice(index + 1) : path;
}

function shortenHome(path: string): string {
  const home = process.env.HOME;
  if (home !== undefined && home !== "" && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

