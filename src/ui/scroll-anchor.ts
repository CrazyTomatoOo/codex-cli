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

/** Content removed above the viewport (mount-window eviction), clamped at the document top. */
export function scrollTopAfterTopRemoval(scrollTop: number, removedLines: number): number {
  return Math.max(0, scrollTop - Math.max(0, removedLines));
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

/** The scroll surface the anchor helper needs; `ScrollView` satisfies it structurally. */
export interface ScrollPortLike {
  readonly scrollTop: number;
  scrollTo(position: number, options?: { disableFollow?: boolean }): void;
  /**
   * Re-measures the document after the mutation. `ScrollView.scrollTo` clamps to the content
   * height known from the last layout, so a compensation that grows the document past that
   * stale height would be silently clamped (and the reader would jump). The app supplies
   * this from `ScrollView.updateLayout`.
   */
  settleLayout?(): void;
}

/** Which kind of local height change a mutation causes (`performance-and-windowing.md` §3.1). */
export type AnchorChange =
  /** Rows appeared/changed entirely below the viewport: the reader must not move. */
  | { readonly kind: "below-viewport" }
  /** Rows were inserted above everything (pagination): compensate by the exact line count. */
  | { readonly kind: "top-insertion"; readonly addedLines: number }
  /** Mount-window eviction removed rows above the viewport: compensate downward. */
  | { readonly kind: "top-removal"; readonly removedLines: number }
  /** One card above/below the viewport changed height; resolved through the card spans. */
  | { readonly kind: "card-height-change" }
  /** Density / `card_style` switch: every row may move; resolved through the anchored card. */
  | { readonly kind: "relayout" };

/**
 * Turns a measured document delta into the matching top change: an insertion above the
 * viewport (positive) or a mount-window removal (negative). Callers measure the real line
 * delta, so a placeholder appearing/disappearing is already inside the number.
 */
export function topDeltaChange(deltaLines: number): AnchorChange {
  return deltaLines >= 0
    ? { kind: "top-insertion", addedLines: deltaLines }
    : { kind: "top-removal", removedLines: -deltaLines };
}

export interface AnchoredChange<T> {
  readonly scroll: ScrollPortLike;
  /** While following the end, pi-tui's native `follow: "end"` owns the position. */
  readonly followingEnd: boolean;
  /** A thunk is evaluated after `mutate()` returns, for deltas only measurable afterwards. */
  readonly change: AnchorChange | (() => AnchorChange);
  /**
   * Card spans measured *before* the mutation (required for card/relayout changes). A thunk
   * is evaluated before `mutate()`, so a caller can capture the live document on demand.
   */
  readonly cardsBefore?: readonly CardSpan[] | (() => readonly CardSpan[]);
  /**
   * Card spans measured *after* the mutation (required for card/relayout changes). A thunk is
   * evaluated after `mutate()` returns — the only correct order for a card pin toggle.
   */
  readonly cardsAfter?: readonly CardSpan[] | (() => readonly CardSpan[]);
  mutate(): T;
}

/**
 * The single "capture anchor → mutate → restore anchor" helper every height-changing local
 * action routes through. It keeps `performance-and-windowing.md` §3.1 in one place instead of
 * per-feature `scrollTop` arithmetic:
 *
 * - below-viewport changes leave `scrollTop` untouched;
 * - a top insertion restores `scrollTopBefore + addedLines`;
 * - a card height change or a global reflow restores the first visible non-placeholder
 *   card's stable `itemId` plus its `inCardOffset` (which also covers "a card above the
 *   viewport grew by Δh"), falling back to the old offset when that card is gone;
 * - while following the end it does nothing at all — the native sticky `follow: "end"`
 *   already pins the view, and calling `scrollToEnd()` here would fight the user's wheel.
 *
 * Every applied scroll uses `disableFollow: true`, so a compensation never silently
 * re-attaches the view to the bottom.
 */
export function runAnchoredChange<T>(input: AnchoredChange<T>): T {
  const resolvedChange = typeof input.change === "function" ? undefined : input.change;
  const kind = resolvedChange?.kind;
  const scrollTopBefore = input.scroll.scrollTop;
  const anchor =
    kind === "card-height-change" || kind === "relayout"
      ? captureScrollAnchor(scrollTopBefore, resolveSpans(input.cardsBefore))
      : undefined;

  const result = input.mutate();

  if (input.followingEnd) return result;

  // The mutation may have changed the document height; refresh it before clamping.
  input.scroll.settleLayout?.();
  const change = resolvedChange ?? (input.change as () => AnchorChange)();
  let target = scrollTopBefore;
  switch (change.kind) {
    case "below-viewport":
      return result;
    case "top-insertion":
      target = scrollTopAfterTopInsertion(scrollTopBefore, change.addedLines);
      break;
    case "top-removal":
      target = scrollTopAfterTopRemoval(scrollTopBefore, change.removedLines);
      break;
    case "card-height-change":
    case "relayout":
      target =
        anchor === undefined ? scrollTopBefore : restoreScrollAnchor(anchor, resolveSpans(input.cardsAfter));
      break;
  }

  input.scroll.scrollTo(target, { disableFollow: true });
  return result;
}

function resolveSpans(spans: readonly CardSpan[] | (() => readonly CardSpan[]) | undefined): readonly CardSpan[] {
  if (spans === undefined) return [];
  return typeof spans === "function" ? spans() : spans;
}

/**
 * Measures the card spans of a flat document slice: `top` is the row where the component
 * starts, `height` its rendered row count. Entries without an `itemId` (spacers, placeholders,
 * notices) are measured so later cards land on the right row but are not anchorable.
 */
export function accumulateCardSpans(
  entries: readonly { readonly component: { render(width: number): readonly string[] }; readonly itemId?: string }[],
  width: number,
): readonly CardSpan[] {
  const spans: CardSpan[] = [];
  let row = 0;
  for (const entry of entries) {
    const height = entry.component.render(width).length;
    if (entry.itemId !== undefined && entry.itemId !== "") {
      spans.push({ id: entry.itemId, top: row, height });
    }
    row += height;
  }
  return spans;
}