import { truncateToWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { Theme } from "../render/palette.js";

/**
 * The fixed one-line amber banner shown while requests are deferred
 * (`interaction-approvals-steer.md` §3): `⏸ N 个请求等待响应 · 按 Ctrl+T 或点击返回处理`.
 *
 * Rendered as a normal layout row (not an overlay) so it never steals focus; a click on it
 * restores the first suspended request exactly like `Ctrl+T`.
 */

export interface SuspendedBannerOptions {
  /** Pending request count while deferred; 0 hides the row entirely. */
  readonly count: () => number;
  readonly theme: () => Theme;
  readonly onRestore: () => void;
}

export class SuspendedBanner implements Component {
  private readonly options: SuspendedBannerOptions;

  constructor(options: SuspendedBannerOptions) {
    this.options = options;
  }

  invalidate(): void {
    // Stateless: the count is read live on every frame.
  }

  render(width: number): readonly string[] {
    const count = this.options.count();
    if (count <= 0) return [];
    const text = `⏸ ${String(count)} 个请求等待响应 · 按 Ctrl+T 或点击返回处理`;
    return [truncateToWidth(this.options.theme().amber(text), width, "", true)];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.options.count() <= 0) return undefined;
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;
    this.options.onRestore();
    return { handled: true };
  }
}