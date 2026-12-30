import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import { OSC133_PROMPT_START, type Palette, bold, defaultPalette, dim } from "../../render/styles.js";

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
  private readonly palette: Palette;
  private readonly steer: boolean;
  private sending: boolean;
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(
    text: string,
    options: { roleLabel?: string; palette?: Palette; steer?: boolean; sending?: boolean } = {},
  ) {
    this.text = text;
    this.roleLabel = options.roleLabel ?? "You";
    this.palette = options.palette ?? defaultPalette;
    this.steer = options.steer ?? false;
    this.sending = options.sending ?? false;
  }

  get body(): string {
    return this.text;
  }

  get isSending(): boolean {
    return this.sending;
  }

  /** Confirms the message: drops the transient `发送中` marker and keeps the steer badge. */
  markSent(): void {
    if (!this.sending) return;
    this.sending = false;
    this.cache = undefined;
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

    let header = `${OSC133_PROMPT_START}${bar}${bold(this.roleLabel)}`;
    if (this.steer) header += `  ${this.palette.accent("插话")}`;
    if (this.sending) header += `  ${dim("发送中")}`;
    const lines: string[] = [pad(header)];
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
