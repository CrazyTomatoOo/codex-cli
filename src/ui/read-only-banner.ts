import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { dim } from "../render/styles.js";

/**
 * Persistent one-line banner for the read-only session view (`lifecycle-and-resume.md` §4.4).
 *
 * It renders as zero lines outside read-only mode, so the VStack slot costs nothing in the
 * normal writable session. The Editor keeps focus and stays editable; only the submit path
 * refuses to send. The trailing `[分叉为新会话继续]` entry is a plain clickable text region
 * (the same hit-region pattern as `ConnectionBanner`), so one click forks the session.
 */
export const READ_ONLY_BANNER_TEXT = "只读模式 · 仅供浏览历史 · /resume 切换会话";
export const READ_ONLY_FORK_LABEL = "[分叉为新会话继续]";

export interface ReadOnlyBannerOptions {
  /** One-click `thread/fork` for the read-only view (`lifecycle-and-resume.md` §4.4). */
  readonly onFork: () => void;
  readonly requestRender?: () => void;
  readonly style?: (text: string) => string;
  readonly actionStyle?: (text: string) => string;
}

export class ReadOnlyBanner implements Component {
  private enabledValue = false;
  private hit: { readonly start: number; readonly end: number } | undefined;

  constructor(private readonly options: ReadOnlyBannerOptions) {}

  get enabled(): boolean {
    return this.enabledValue;
  }

  setEnabled(enabled: boolean): void {
    this.enabledValue = enabled;
    this.options.requestRender?.();
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    if (!this.enabledValue) {
      this.hit = undefined;
      return [];
    }
    const effectiveWidth = Math.max(1, Math.floor(width));
    const style = this.options.style ?? dim;
    const actionStyle = this.options.actionStyle ?? ((text: string) => text);
    const head = `${READ_ONLY_BANNER_TEXT} · `;
    const headWidth = visibleWidth(head);
    if (headWidth + visibleWidth(READ_ONLY_FORK_LABEL) > effectiveWidth) {
      // No room for the action: keep the explanation, drop the button.
      this.hit = undefined;
      return [truncateToWidth(style(READ_ONLY_BANNER_TEXT), effectiveWidth, "…", true)];
    }
    const line = `${style(head)}${actionStyle(READ_ONLY_FORK_LABEL)}`;
    this.hit = { start: headWidth, end: headWidth + visibleWidth(READ_ONLY_FORK_LABEL) - 1 };
    return [truncateToWidth(line, effectiveWidth, "", true)];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") return { handled: true };
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
    const hit = this.hit;
    if (hit === undefined || event.x < hit.start || event.x > hit.end) return undefined;
    this.options.onFork();
    this.options.requestRender?.();
    return { handled: true };
  }
}
