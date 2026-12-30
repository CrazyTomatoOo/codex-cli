import {
  getNativeClipboard,
  matchesKey,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";

import { formatByteSize } from "../../backend/output-buffer.js";
import type { Theme } from "../../render/palette.js";
import type { FullViewDocument } from "../cards/base-card.js";

export type { FullViewDocument } from "../cards/base-card.js";

export interface FullViewOverlayOptions {
  readonly document: FullViewDocument;
  readonly theme: Theme;
  /** Total overlay rows (top border + content + status + bottom border), as opened. */
  readonly height?: number;
  readonly requestRender?: () => void;
  readonly onClose?: () => void;
  readonly copyText?: (text: string) => void | Promise<void>;
  readonly notify?: (message: string) => void;
}

const HORIZONTAL_STEP = 12;
const STATUS_HINT = "↑↓ PgUp/PgDn 滚动 · ←→ 横移 · m 折行 · c 复制 · q/Esc 关闭";

/**
 * Full-view reader (`timeline-layout.md` §6).
 *
 * The root component captures viewport input and renders **its own slice**: pi-tui's
 * `ScrollView` does not scroll inside an overlay, so no scroll view is involved. It binds to
 * the underlying `FullViewDocument`, so a running command keeps appending and a spilled
 * buffer is read back on demand.
 */
export class FullViewOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly document: FullViewDocument;
  private readonly theme: Theme;
  private readonly height: number;
  private readonly requestRenderCallback: () => void;
  private readonly onCloseCallback: (() => void) | undefined;
  private readonly copyCallback: (text: string) => void | Promise<void>;
  private readonly notifyCallback: (message: string) => void;
  private readonly unsubscribe: (() => void) | undefined;

  private offset = 0;
  private pan = 0;
  private softWrap: boolean;
  private loadedLines: readonly string[] | undefined;
  private previousMaxScrollTop = 0;
  private pendingFollow = false;
  private lastContentRows = 1;
  private disposed = false;

  constructor(options: FullViewOverlayOptions) {
    this.document = options.document;
    this.theme = options.theme;
    this.height = Math.max(1, Math.floor(options.height ?? 20));
    this.requestRenderCallback = options.requestRender ?? (() => {});
    this.onCloseCallback = options.onClose;
    this.copyCallback = options.copyText ?? defaultCopyText;
    this.notifyCallback = options.notify ?? (() => {});
    this.softWrap = options.document.wrapDefault ?? true;

    this.unsubscribe = options.document.subscribe?.(() => {
      this.pendingFollow = this.offset >= this.previousMaxScrollTop;
      this.requestRenderCallback();
    });

    if (options.document.readLines !== undefined) {
      const readLines = options.document.readLines.bind(options.document);
      void readLines()
        .then((lines) => {
          if (this.disposed) return;
          this.loadedLines = lines;
          this.requestRenderCallback();
        })
        .catch(() => {
          // The synchronous tail remains usable; never crash the reader on a read error.
        });
    }
  }

  invalidate(): void {
    // Rendering is cheap and recomputed from the live document each frame.
  }

  get scrollTop(): number {
    return this.offset;
  }

  get panColumn(): number {
    return this.pan;
  }

  get wrap(): boolean {
    return this.softWrap;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const effectiveHeight = this.height;
    const raw = this.sourceLines();

    if (effectiveWidth < 4 || effectiveHeight < 4) {
      const rows: string[] = [];
      for (let index = 0; index < effectiveHeight; index++) {
        rows.push(truncateToWidth(raw[index] ?? "", effectiveWidth, "", true));
      }
      return rows;
    }

    const inner = effectiveWidth - 4;
    const contentRows = Math.max(1, effectiveHeight - 3);
    this.lastContentRows = contentRows;

    const visual = this.visualLines(raw, inner);
    const maxScroll = Math.max(0, visual.length - contentRows);
    if (this.pendingFollow) {
      this.offset = maxScroll;
      this.pendingFollow = false;
    }
    this.offset = Math.min(maxScroll, Math.max(0, this.offset));
    this.previousMaxScrollTop = maxScroll;

    const slice = visual.slice(this.offset, this.offset + contentRows);
    const lines: string[] = [this.topBorder(effectiveWidth, inner)];

    for (let index = 0; index < contentRows; index++) {
      const row = slice[index];
      const content =
        row === undefined
          ? ""
          : this.softWrap
            ? row
            : sliceByColumn(row, this.pan, inner, true);
      lines.push(`│ ${truncateToWidth(content, inner, "", true)} │`);
    }

    lines.push(this.statusRow(effectiveWidth, inner, visual.length, contentRows));
    lines.push(`╰${"─".repeat(Math.max(0, effectiveWidth - 2))}╯`);
    return lines.map((line) => padLine(line, effectiveWidth));
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.onCloseCallback?.();
      return;
    }
    if (matchesKey(data, "up")) {
      this.offset = Math.max(0, this.offset - 1);
      this.clampOffset();
    } else if (matchesKey(data, "down")) {
      this.offset += 1;
      this.clampOffset();
    } else if (matchesKey(data, "pageUp")) {
      this.offset = Math.max(0, this.offset - this.pageStep());
      this.clampOffset();
    } else if (matchesKey(data, "pageDown")) {
      this.offset += this.pageStep();
      this.clampOffset();
    } else if (matchesKey(data, "left")) {
      if (!this.softWrap) this.pan = Math.max(0, this.pan - HORIZONTAL_STEP);
    } else if (matchesKey(data, "right")) {
      if (!this.softWrap) this.pan += HORIZONTAL_STEP;
    } else if (matchesKey(data, "0")) {
      this.offset = 0;
      this.pan = 0;
    } else if (matchesKey(data, "m")) {
      this.softWrap = !this.softWrap;
      this.pan = 0;
    } else if (matchesKey(data, "c")) {
      void this.copyPlainText();
      return;
    } else {
      return;
    }
    this.requestRenderCallback();
  }

  /** Detaches from the live document. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
  }

  private sourceLines(): readonly string[] {
    if (this.loadedLines !== undefined) return this.loadedLines;
    const lines = this.document.lines();
    if (lines.length > 0) return lines;
    const plain = this.document.plainText();
    return plain === "" ? [] : plain.split("\n");
  }

  private visualLines(raw: readonly string[], inner: number): string[] {
    if (!this.softWrap) return [...raw];
    const rows: string[] = [];
    for (const line of raw) {
      if (line === "") rows.push("");
      else rows.push(...wrapTextWithAnsi(line, inner));
    }
    return rows;
  }

  private clampOffset(): void {
    this.offset = Math.max(0, Math.min(this.previousMaxScrollTop, this.offset));
  }

  private pageStep(): number {
    return Math.max(1, this.lastContentRows);
  }

  private topBorder(width: number, inner: number): string {
    const title = `全文 · ${this.document.title}`;
    const prefix = "╭─ ";
    const suffix = "─╮";
    const available = width - visibleWidth(prefix) - 1 - visibleWidth(suffix) - 1;
    if (available < 1) return padLine(`${prefix}${truncateToWidth(title, Math.max(0, width - 3), "…")}`, width);

    const titleCut = visibleWidth(title) > available ? truncateToWidth(title, available, "…") : title;
    const dashes = Math.max(1, width - visibleWidth(prefix) - visibleWidth(titleCut) - 1 - visibleWidth(suffix));
    void inner;
    return padLine(`${prefix}${titleCut} ${"─".repeat(dashes)}${suffix}`, width);
  }

  private statusRow(width: number, inner: number, total: number, contentRows: number): string {
    const start = total === 0 ? 0 : this.offset + 1;
    const end = Math.min(total, this.offset + contentRows);
    const position =
      this.pan > 0 ? `→${String(this.pan)} · ${String(start)}-${String(end)}` : `${String(start)}-${String(end)}`;
    const left = truncateToWidth(STATUS_HINT, Math.max(0, inner - visibleWidth(position) - 1), "…", false);
    const padding = Math.max(0, inner - visibleWidth(left) - visibleWidth(position));
    const content = padLine(`${left}${" ".repeat(padding)}${position}`, inner);
    void width;
    return `│ ${content} │`;
  }

  private async copyPlainText(): Promise<void> {
    try {
      const text =
        this.document.readPlainText === undefined
          ? this.document.plainText()
          : await this.document.readPlainText();
      await this.copyCallback(text);
      this.notifyCallback(`已复制 ${formatByteSize(Buffer.byteLength(text, "utf8"))} 到剪贴板`);
    } catch {
      this.notifyCallback("复制失败");
    }
  }
}

function padLine(line: string, width: number): string {
  return truncateToWidth(line, width, "", true);
}

async function defaultCopyText(text: string): Promise<void> {
  const clipboard = getNativeClipboard();
  if (clipboard?.setText !== undefined) {
    await clipboard.setText(text);
  }
}