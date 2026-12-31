import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, dim } from "../../render/styles.js";

/**
 * A one-liner (or wrapped paragraph) in the timeline: warnings, retry hints, turn
 * interruption markers and the backend-disconnected notice. Not a card: no frame, no rail.
 */
/** A one-click entry appended below the notice text (`lifecycle-and-resume.md` §4.3). */
export interface NoticeAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface NoticeCardOptions {
  readonly style?: (text: string) => string;
  readonly palette?: Palette;
  readonly action?: NoticeAction;
}

export class NoticeCard implements Component {
  private readonly text: string;
  private readonly style: (text: string) => string;
  private readonly palette: Palette;
  private readonly action: NoticeAction | undefined;
  private cache: { width: number; lines: readonly string[] } | undefined;
  private actionRow: { readonly row: number; readonly start: number; readonly end: number } | undefined;

  constructor(text: string, options: NoticeCardOptions = {}) {
    this.palette = options.palette ?? defaultPalette;
    this.text = text;
    this.style = options.style ?? dim;
    this.action = options.action;
  }

  get body(): string {
    return this.text;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache?.width === effectiveWidth) return this.cache.lines;

    const lines: string[] = [];
    for (const sourceLine of this.text.split("\n")) {
      const wrapped = sourceLine === "" ? [""] : wrapTextWithAnsi(sourceLine, effectiveWidth);
      for (const line of wrapped) lines.push(truncateToWidth(this.style(line), effectiveWidth, "", true));
    }
    this.actionRow = undefined;
    if (this.action !== undefined) {
      const row = lines.length;
      const label = this.palette.accent(this.action.label);
      lines.push(truncateToWidth(label, effectiveWidth, "", true));
      this.actionRow = { row, start: 0, end: Math.min(effectiveWidth, visibleWidth(this.action.label)) - 1 };
    }
    const result = lines.length > 0 ? lines : [truncateToWidth("", effectiveWidth, "", true)];

    this.cache = { width: effectiveWidth, lines: result };
    return result;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const row = this.actionRow;
    if (row === undefined || event.y !== row.row || event.x < row.start || event.x > row.end) return undefined;
    this.action?.onClick();
    return { handled: true };
  }
}