import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, dim } from "../../render/styles.js";

/**
 * A one-liner (or wrapped paragraph) in the timeline: warnings, retry hints, turn
 * interruption markers and the backend-disconnected notice. Not a card: no frame, no rail.
 */
export class NoticeCard implements Component {
  private readonly text: string;
  private readonly style: (text: string) => string;
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(text: string, options: { style?: (text: string) => string; palette?: Palette } = {}) {
    const palette = options.palette ?? defaultPalette;
    this.text = text;
    this.style = options.style ?? dim;
    void palette;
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
    const result = lines.length > 0 ? lines : [truncateToWidth("", effectiveWidth, "", true)];

    this.cache = { width: effectiveWidth, lines: result };
    return result;
  }
}