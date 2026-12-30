import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import { OSC133_PROMPT_START, type Palette, bold, defaultPalette } from "../../render/styles.js";

/**
 * A user message, rendered bare: an accent bar and a bold role line, no box.
 * Spec: `timeline-layout.md` §1 ("用户消息：左侧 accent 竖条 ▎ + 加粗角色行").
 *
 * The first byte of line 0 is the OSC 133 prompt-start marker, which is what pi-tui's
 * `tui.altScreen.previousPrompt`/`nextPrompt` scan for. The marker is zero-width and is
 * stripped before anything reaches the terminal.
 */
export class UserMessageCard implements Component {
  private readonly text: string;
  private readonly roleLabel: string;
  private readonly badge: string | null;
  private readonly palette: Palette;
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(text: string, options: { roleLabel?: string; palette?: Palette; badge?: string | null } = {}) {
    this.text = text;
    this.roleLabel = options.roleLabel ?? "You";
    this.badge = options.badge ?? null;
    this.palette = options.palette ?? defaultPalette;
  }

  get body(): string {
    return this.text;
  }

  /** Drops the per-width cache; streamed content is immutable, so this is only for theme changes. */
  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache?.width === effectiveWidth) return this.cache.lines;

    const lines = this.build(effectiveWidth);
    this.cache = { width: effectiveWidth, lines };
    return lines;
  }

  private build(width: number): readonly string[] {
    const bar = `${this.palette.accent("▎")} `;
    const contentWidth = Math.max(1, width - visibleWidth(bar));
    const pad = (line: string): string => truncateToWidth(line, width, "", true);

    const badge = this.badge === null || this.badge === "" ? "" : `  ${this.palette.accent(this.badge)}`;
    const lines: string[] = [pad(`${OSC133_PROMPT_START}${bar}${bold(this.roleLabel)}${badge}`)];
    for (const sourceLine of this.text.split("\n")) {
      if (sourceLine === "") {
        lines.push(pad(bar));
        continue;
      }
      for (const wrapped of wrapTextWithAnsi(sourceLine, contentWidth)) {
        lines.push(pad(bar + wrapped));
      }
    }
    return lines;
  }
}