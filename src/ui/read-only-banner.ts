import { truncateToWidth, type Component } from "@earendil-works/pi-tui";

import { dim } from "../render/styles.js";

/**
 * Persistent one-line banner for the read-only session view (`lifecycle-and-resume.md` §4.4).
 *
 * It renders as zero lines outside read-only mode, so the VStack slot costs nothing in the
 * normal writable session. It is deliberately non-focusable: the Editor keeps focus and stays
 * editable; only the submit path refuses to send.
 */
export const READ_ONLY_BANNER_TEXT =
  "只读模式 · 仅供浏览历史 · /resume 切换会话 · /fork 分叉为新会话";

export class ReadOnlyBanner implements Component {
  private enabledValue = false;

  get enabled(): boolean {
    return this.enabledValue;
  }

  setEnabled(enabled: boolean): void {
    this.enabledValue = enabled;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    if (!this.enabledValue) return [];
    const effectiveWidth = Math.max(1, Math.floor(width));
    return [truncateToWidth(dim(READ_ONLY_BANNER_TEXT), effectiveWidth, "…", true)];
  }
}
