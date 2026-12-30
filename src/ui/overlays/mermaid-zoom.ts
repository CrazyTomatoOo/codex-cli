import {
  getNativeClipboard,
  matchesKey,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";

import { formatByteSize } from "../../backend/output-buffer.js";
import type { Theme } from "../../render/palette.js";
import type { FullViewDocument } from "../cards/base-card.js";

export type MermaidZoomMode = "diagram" | "source";

export interface MermaidZoomOverlayOptions {
  readonly document: FullViewDocument;
  readonly theme: Theme;
  /** Total overlay rows (top border + content + status + bottom border), as opened. */
  readonly height?: number;
  /** Which pane opens first; defaults to the diagram when the document has one. */
  readonly startMode?: MermaidZoomMode;
  readonly requestRender?: () => void;
  readonly onClose?: () => void;
  readonly copyText?: (text: string) => void | Promise<void>;
  readonly notify?: (message: string) => void;
}

/** Columns per `←`/`→` press (`timeline-layout.md` §6). */
export const MERMAID_PAN_STEP = 12;
/** Longest first: the status row picks the widest one that fits next to the position. */
const HINT_VARIANTS = [
  "↑↓ PgUp/PgDn 滚动 · ←→ 平移 · 0 复位 · m 切换 · q/Esc 关闭",
  "↑↓ PgUp/PgDn 滚动 · ←→ 平移 · m 切换 · q/Esc 关闭",
  "↑↓ 滚动 · ←→ 平移 · m 切换 · q/Esc 关闭",
  "←→ 平移 · m 切换 · q 关闭",
  "m 切换 · q 关闭",
  "q 关闭",
];

/**
 * The Mermaid zoom reader (`timeline-layout.md` §3 + §6, `README.md` §4.8).
 *
 * Reads the card's **untruncated** full diagram lines (or the raw source), so a drawing wider
 * than the 120-column inline cap is still complete here. Like `FullViewOverlay` it captures
 * viewport input and renders its own slice — pi-tui overlays do not scroll an inner
 * `ScrollView`.
 */
export class MermaidZoomOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly document: FullViewDocument;
  private readonly theme: Theme;
  private readonly height: number;
  private readonly requestRenderCallback: () => void;
  private readonly onCloseCallback: (() => void) | undefined;
  private readonly copyCallback: (text: string) => void | Promise<void>;
  private readonly notifyCallback: (message: string) => void;

  private mode: MermaidZoomMode;
  private offset = 0;
  private pan = 0;
  private lastContentRows = 1;
  private previousMaxScrollTop = 0;

  constructor(options: MermaidZoomOverlayOptions) {
    this.document = options.document;
    this.theme = options.theme;
    this.height = Math.max(1, Math.floor(options.height ?? 20));
    this.requestRenderCallback = options.requestRender ?? (() => {});
    this.onCloseCallback = options.onClose;
    this.copyCallback = options.copyText ?? defaultCopyText;
    this.notifyCallback = options.notify ?? (() => {});
    this.mode = options.startMode ?? (options.document.lines().length > 0 ? "diagram" : "source");
  }

  invalidate(): void {
    // Rebuilt from the live document every frame; slicing is cheap.
  }

  get scrollTop(): number {
    return this.offset;
  }

  get panColumn(): number {
    return this.pan;
  }

  get viewMode(): MermaidZoomMode {
    return this.mode;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const effectiveHeight = this.height;
    const raw = this.modeLines();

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

    const maxScroll = Math.max(0, raw.length - contentRows);
    this.offset = Math.min(maxScroll, Math.max(0, this.offset));
    this.previousMaxScrollTop = maxScroll;

    const lines: string[] = [this.topBorder(effectiveWidth, inner)];
    for (let index = 0; index < contentRows; index++) {
      const row = raw[this.offset + index];
      const content = row === undefined ? "" : this.panOne(row, inner);
      lines.push(`│ ${content} │`);
    }
    lines.push(this.statusRow(inner, raw.length, contentRows));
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
      this.pan = Math.max(0, this.pan - MERMAID_PAN_STEP);
    } else if (matchesKey(data, "right")) {
      this.pan += MERMAID_PAN_STEP;
    } else if (matchesKey(data, "0")) {
      this.offset = 0;
      this.pan = 0;
    } else if (matchesKey(data, "m")) {
      this.mode = this.mode === "diagram" ? "source" : "diagram";
      this.pan = 0;
      this.offset = 0;
      this.previousMaxScrollTop = 0;
    } else if (matchesKey(data, "c")) {
      void this.copyPlainText();
      return;
    } else {
      return;
    }
    this.requestRenderCallback();
  }

  /** Detaches the reader; safe to call twice. */
  dispose(): void {
    // Nothing to unsubscribe: the document is read on demand.
  }

  private modeLines(): readonly string[] {
    if (this.mode === "source") return splitSource(this.document.plainText());
    return this.document.lines();
  }

  /** Horizontal pan: columns are cut strictly so a wide glyph never overruns the frame. */
  private panOne(row: string, inner: number): string {
    const cut = this.pan === 0 ? sliceByColumn(row, 0, inner, true) : sliceByColumn(row, this.pan, inner, true);
    return truncateToWidth(cut, inner, "", true);
  }

  private pageStep(): number {
    return Math.max(1, this.lastContentRows);
  }

  private clampOffset(): void {
    this.offset = Math.max(0, Math.min(this.previousMaxScrollTop, this.offset));
  }

  private topBorder(width: number, inner: number): string {
    const mode = this.mode === "source" ? " · 源码" : "";
    const title = `放大 · ${this.document.title}${mode}`;
    const prefix = "╭─ ";
    const suffix = "─╮";
    const available = width - visibleWidth(prefix) - 1 - visibleWidth(suffix) - 1;
    if (available < 1) return padLine(`${prefix}${truncateToWidth(title, Math.max(0, width - 3), "…")}`, width);

    const titleCut = visibleWidth(title) > available ? truncateToWidth(title, available, "…") : title;
    const dashes = Math.max(1, width - visibleWidth(prefix) - visibleWidth(titleCut) - 1 - visibleWidth(suffix));
    void inner;
    return padLine(`${prefix}${titleCut} ${"─".repeat(dashes)}${suffix}`, width);
  }

  private statusRow(inner: number, total: number, contentRows: number): string {
    const start = total === 0 ? 0 : Math.min(this.offset + 1, total);
    const end = Math.min(total, this.offset + contentRows);
    // A narrow overlay drops the pane name first; the position itself always stays readable.
    const pane = inner >= 40 ? `${this.mode === "source" ? "源码" : "图形"} · ` : "";
    const counter = `${String(start)}-${String(end)}/${String(total)}`;
    const position = this.pan > 0 ? `${pane}→${String(this.pan)} · ${counter}` : `${pane}${counter}`;
    const available = Math.max(0, inner - visibleWidth(position) - 1);
    const hint = HINT_VARIANTS.find((variant) => visibleWidth(variant) <= available) ?? HINT_VARIANTS.at(-1) ?? "";
    const left = truncateToWidth(hint, available, "…", false);
    const padding = Math.max(0, inner - visibleWidth(left) - visibleWidth(position));
    return `│ ${padLine(`${left}${" ".repeat(padding)}${position}`, inner)} │`;
  }

  private async copyPlainText(): Promise<void> {
    try {
      const text = this.document.readPlainText === undefined ? this.document.plainText() : await this.document.readPlainText();
      await this.copyCallback(text);
      this.notifyCallback(`已复制 ${formatByteSize(Buffer.byteLength(text, "utf8"))} 到剪贴板`);
    } catch {
      this.notifyCallback("复制失败");
    }
  }
}

function splitSource(source: string): string[] {
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function padLine(line: string, width: number): string {
  return truncateToWidth(line, width, "", true);
}

async function defaultCopyText(text: string): Promise<void> {
  const clipboard = getNativeClipboard();
  if (clipboard?.setText !== undefined) await clipboard.setText(text);
}