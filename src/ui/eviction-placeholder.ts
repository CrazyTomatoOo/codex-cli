import { truncateToWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { Theme } from "../render/palette.js";

/**
 * The single collapse placeholder at the very top of the timeline
 * (`performance-and-windowing.md` §2.3).
 *
 * Mount-window eviction detaches the oldest Turns' component trees. One 1-line, muted,
 * clickable row explains what happened and re-expands the adjacent window on click. It is
 * always document child 0, so an upward page insert lands below it and the oldest visible
 * row keeps its meaning.
 */

export interface EvictionPlaceholderOptions {
  readonly count: number;
  readonly theme: Theme;
  /** Left click / the `codex.expand-collapsed-history` action: re-expand the adjacent window. */
  onActivate(): void;
}

/** Stable identity for a zero-count placeholder, so `render` allocates nothing per frame. */
const NO_LINES: readonly string[] = [];

export function evictionPlaceholderText(count: number): string {
  return `⋯ 上方 ${String(count)} 个较早的 Turn 已收起（释放内存） · 点击此处重新展开`;
}

export class EvictionPlaceholder implements Component {
  private readonly theme: Theme;
  private readonly onActivate: () => void;
  private countValue: number;
  private cache: { readonly key: string; readonly lines: readonly string[] } | undefined;

  constructor(options: EvictionPlaceholderOptions) {
    this.theme = options.theme;
    this.onActivate = options.onActivate;
    this.countValue = Math.max(0, Math.floor(options.count));
  }

  get count(): number {
    return this.countValue;
  }

  setCount(count: number): void {
    const next = Math.max(0, Math.floor(count));
    if (next === this.countValue) return;
    this.countValue = next;
    this.cache = undefined;
  }

  /** Theme change: the muted style is baked into the cached row. */
  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    if (this.countValue <= 0) return NO_LINES;
    const effectiveWidth = Math.max(1, Math.floor(width));
    const key = `${String(effectiveWidth)}|${String(this.countValue)}`;
    if (this.cache?.key === key) return this.cache.lines;

    const lines = [truncateToWidth(this.theme.muted(evictionPlaceholderText(this.countValue)), effectiveWidth, "…", true)];
    this.cache = { key, lines };
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.countValue <= 0) return undefined;
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
    this.onActivate();
    return { handled: true };
  }
}