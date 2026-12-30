import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, dim } from "../../render/styles.js";

export interface TurnErrorCardOptions {
  readonly message: string;
  readonly details?: readonly string[];
  readonly palette?: Palette;
  readonly requestRender: () => void;
  /**
   * The `[重试]` slot. Ticket #25 owns the reconnect/retry state machine; this ticket only
   * renders the affordance and this explicit extension point.
   */
  readonly onRetry?: () => void;
}

/**
 * Red-bordered failed-Turn card (`lifecycle-and-resume.md` §5.2): `✗ Turn 失败 · <message>`,
 * expandable diagnostics, and the `[重试]` slot owned by ticket #25.
 */
export class TurnErrorCard implements Component {
  private readonly options: TurnErrorCardOptions;
  private readonly palette: Palette;
  private expanded = false;
  private retryRegion: { start: number; end: number } | undefined;

  constructor(options: TurnErrorCardOptions) {
    this.options = options;
    this.palette = options.palette ?? defaultPalette;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const inner = Math.max(1, effectiveWidth - 4);
    const rows: string[] = [];

    const headLabel = "╭─ ✗ Turn 失败 ";
    const retryLabel = " [重试] ";
    const fill = Math.max(0, effectiveWidth - visibleWidth(headLabel) - visibleWidth(retryLabel) - 1);
    const top = `${headLabel}${"─".repeat(fill)}${retryLabel}╮`;
    this.retryRegion = {
      start: visibleWidth(headLabel) + fill + 1,
      end: visibleWidth(headLabel) + fill + visibleWidth("[重试]"),
    };
    rows.push(this.palette.error(truncateToWidth(top, effectiveWidth, "", true)));

    for (const line of wrapTextWithAnsi(this.options.message, inner)) rows.push(this.row(line, inner));
    rows.push(this.row(dim(this.expanded ? "[收起]" : "[详情]"), inner));

    if (this.expanded) {
      for (const detail of this.options.details ?? []) {
        for (const line of wrapTextWithAnsi(`· ${detail}`, inner)) rows.push(this.row(dim(line), inner));
      }
    }

    rows.push(this.palette.error(`╰${"─".repeat(Math.max(0, effectiveWidth - 2))}╯`));
    return rows;
  }

  invalidate(): void {
    // Layout is derived from options + expanded flag; no cross-frame cache to drop.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;

    if (event.y === 0 && this.retryRegion !== undefined && event.x >= this.retryRegion.start && event.x <= this.retryRegion.end) {
      this.options.onRetry?.();
      return { handled: true };
    }

    this.expanded = !this.expanded;
    this.options.requestRender();
    return { handled: true };
  }

  private row(content: string, inner: number): string {
    const clipped = truncateToWidth(content, inner, "…");
    const padding = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
    return `${this.palette.error("│")} ${clipped}${padding} ${this.palette.error("│")}`;
  }
}
