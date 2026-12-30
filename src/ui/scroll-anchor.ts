/**
 * Scroll anchoring helper (spec `performance-and-windowing.md` §3.1/§3.2).
 *
 * Pure functions only: the caller measures card spans before and after a layout change and
 * applies the returned `scrollTop` with `disableFollow: true`. Keeping this independent of
 * `ScrollView` makes it reusable by every height-changing action (card pin, density switch,
 * card-style switch, top insertion, mount-window eviction).
 */

export interface CardSpan {
  readonly id: string;
  /** Row where the card starts in the rendered document (not the viewport). */
  readonly top: number;
  /** Visual row count of the card. */
  readonly height: number;
}

export interface ScrollAnchor {
  /** Stable card id (protocol item id), never an array index. */
  readonly itemId: string;
  /** How far into the card the viewport top sits (`scrollTop - card.top`). */
  readonly inCardOffset: number;
  /** The scroll offset to fall back to when the card is gone. */
  readonly scrollTop: number;
}

/** The first card intersecting the viewport top; `undefined` when scrolled below content. */
export function captureScrollAnchor(scrollTop: number, cards: readonly CardSpan[]): ScrollAnchor | undefined {
  for (const card of cards) {
    if (card.height <= 0) continue;
    if (card.top + card.height <= scrollTop) continue;
    return { itemId: card.id, inCardOffset: scrollTop - card.top, scrollTop };
  }
  return undefined;
}

/**
 * Re-locates the anchored card after a reflow. If it is no longer mounted (evicted), keeps
 * the previous scroll position instead of jumping to the bottom.
 */
export function restoreScrollAnchor(anchor: ScrollAnchor, cards: readonly CardSpan[]): number {
  const card = cards.find((candidate) => candidate.id === anchor.itemId);
  if (card === undefined) return Math.max(0, anchor.scrollTop);
  return Math.max(0, card.top + anchor.inCardOffset);
}

/**
 * A single card above the viewport changed height: shift by `deltaHeight` so the reader's
 * visible rows do not move. Changes at or below the top edge need no compensation.
 */
export function scrollTopAfterHeightChange(input: {
  readonly scrollTop: number;
  readonly cardTop: number;
  readonly deltaHeight: number;
}): number {
  if (input.cardTop >= input.scrollTop) return input.scrollTop;
  return Math.max(0, input.scrollTop + input.deltaHeight);
}

/** Content inserted above the viewport (pagination / collapsed-history expansion). */
export function scrollTopAfterTopInsertion(scrollTop: number, addedLines: number): number {
  return Math.max(0, scrollTop + Math.max(0, addedLines));
}

/**
 * The only four situations that may force the timeline back to following the end
 * (`performance-and-windowing.md` §3.2). Everything else must keep the reader's position.
 */
export const FORCE_FOLLOW_REASONS = [
  "user-turn-start",
  "scroll-to-latest",
  "session-restore",
  "collapsed-history-jump-to-latest",
] as const;

export type ForceFollowReason = (typeof FORCE_FOLLOW_REASONS)[number];

export function shouldForceFollow(reason: string): reason is ForceFollowReason {
  return (FORCE_FOLLOW_REASONS as readonly string[]).includes(reason);
}