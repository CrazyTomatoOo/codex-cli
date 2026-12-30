/**
 * Mount window policy (`performance-and-windowing.md` §1.1, §2.2-§2.3).
 *
 * Two layers of protection keep a multi-hour session responsive:
 *
 * 1. **Card render caches** (`base-card.ts`) make one frame over thousands of mounted
 *    components cheap (~1.5 ms at 6000 cards). That is the first line of defence and the
 *    reason no viewport-virtualising container is used: `AltScreenSearchIndex`, the OSC 133
 *    prompt jump and cross-row mouse selection all read the *complete* `scrollContentLines`.
 * 2. **A mounted window** caps how many Turn component trees stay attached to the document.
 *    Data-layer objects stay in the `SessionStore`; only the component instances (and their
 *    caches) are detached, which is what bounds memory over thousands of Turns.
 *
 * This module is deliberately pure: it decides *whether* and *what* may be evicted, while
 * the caller owns the effects (detaching components, `scrollTop` compensation). Keeping the
 * rules pure is what makes "never the active Turn, never the viewport" testable.
 *
 * Domain vocabulary: `GLOSSARY.md` — **挂载窗口（Mounted Window）**.
 */

/** Limits from the spec table. The `>` comparisons are part of the contract. */
export const MOUNT_LIMITS = {
  /** Mounted complete Turns > 300 triggers a collapse check. */
  turns: 300,
  /** Mounted card components > 2500 triggers a collapse check. */
  cards: 2500,
  /** Mounted visual lines > 60 000 triggers a collapse check. */
  lines: 60_000,
  /** Hard fallback while the reader is above the fold: > 5000 cards forces one batch. */
  hardCards: 5000,
  /** Turns per collapse batch. */
  batchTurns: 50,
  /** Turns re-expanded by one placeholder click / `codex.expand-collapsed-history`. */
  expandTurns: 20,
  /** Never touch anything within this many rows above `scrollTop`. */
  guardRows: 200,
  /** Reading protection: more than this many screens above the bottom suspends soft eviction. */
  screensAboveFold: 3,
  /** A synchronous macrotask may never first-mount more than this many cards. */
  syncMountCards: 300,
  /** Slice size for a larger cold mount, one slice per `setTimeout(…, 0)` macrotask. */
  sliceCards: 150,
} as const;

/** One mounted Turn: a contiguous block of the document, oldest first. */
export interface MountedTurn {
  readonly turnId: string;
  /** Document row where this Turn's first line sits (0-based). */
  readonly top: number;
  /** Visual rows of the whole Turn block. */
  readonly height: number;
  /** Card components inside the Turn (spacers excluded). */
  readonly cards: number;
  /** A Turn is only evictable once it is finished. */
  readonly complete: boolean;
  /** Stable ids of the item cards this Turn owns, for pin/selection accounting. */
  readonly itemIds?: readonly string[];
}

export interface MountStats {
  readonly turns: number;
  readonly cards: number;
  readonly lines: number;
}

/** Counts only *complete* Turns, exactly as the spec's thresholds read. */
export function mountStats(turns: readonly MountedTurn[]): MountStats {
  let completeTurns = 0;
  let cards = 0;
  let lines = 0;
  for (const turn of turns) {
    if (turn.complete) completeTurns += 1;
    cards += turn.cards;
    lines += turn.height;
  }
  return { turns: completeTurns, cards, lines };
}

export function exceedsSoftLimit(stats: MountStats): boolean {
  return (
    stats.turns > MOUNT_LIMITS.turns || stats.cards > MOUNT_LIMITS.cards || stats.lines > MOUNT_LIMITS.lines
  );
}

export interface ViewportSnapshot {
  readonly scrollTop: number;
  readonly followingEnd: boolean;
  readonly viewportHeight: number;
  readonly documentLines: number;
}

/**
 * Reading-protection period: the reader scrolled well above the bottom, so collapsing the
 * top could yank content out from under them. Mirrors `followingEnd === false` plus
 * "further than three viewports from the bottom".
 */
export function isReadingAboveFold(viewport: ViewportSnapshot): boolean {
  if (viewport.followingEnd) return false;
  const rowsBelowViewport = viewport.documentLines - viewport.scrollTop - viewport.viewportHeight;
  return rowsBelowViewport > MOUNT_LIMITS.screensAboveFold * Math.max(1, viewport.viewportHeight);
}

export interface EvictionRequest extends ViewportSnapshot {
  readonly turns: readonly MountedTurn[];
  readonly stats: MountStats;
  readonly activeTurnId: string | null;
}

/**
 * Which Turn ids may be collapsed right now, oldest first. An empty array means "leave the
 * document alone" — either nothing is over budget, the reader is protected, or no Turn is
 * far enough above the viewport.
 *
 * The caller must invoke this only at a **safe moment** (after an upward page insert, or
 * after `turn/completed` has settled) — never mid-stream-delta or during a text-selection
 * drag. This function cannot see those states.
 */
export function planEviction(request: EvictionRequest): readonly string[] {
  if (!exceedsSoftLimit(request.stats)) return [];

  const protectedReading = isReadingAboveFold(request);
  if (protectedReading && request.stats.cards <= MOUNT_LIMITS.hardCards) {
    // Temporary overflow is intentional: the reader is up in the history and must not see
    // rows vanish. Only the hard card cap can override this.
    return [];
  }

  const candidates = evictablePrefix(request);
  if (candidates.length === 0) return [];

  if (protectedReading) {
    return candidates.slice(0, MOUNT_LIMITS.batchTurns).map((turn) => turn.turnId);
  }

  const planned: string[] = [];
  let remaining = request.stats;
  let cursor = 0;
  while (
    exceedsSoftLimit(remaining) &&
    cursor < candidates.length &&
    // Whole batches only; a partial tail would break the "50 Turns per batch" contract.
    planned.length < candidates.length
  ) {
    const batch = candidates.slice(cursor, cursor + MOUNT_LIMITS.batchTurns);
    if (batch.length === 0) break;
    for (const turn of batch) planned.push(turn.turnId);
    cursor += batch.length;
    remaining = recomputeAfter(remaining, batch);
  }
  // Never detach the entire document: something has to anchor `scrollTop`.
  if (planned.length >= request.turns.length) return [];
  return planned;
}

/**
 * The contiguous prefix of Turns that is safe to remove: finished, not the active Turn, and
 * entirely more than `guardRows` above the viewport top. Eviction always starts at the very
 * top of the timeline, so the first ineligible Turn stops the scan.
 */
function evictablePrefix(request: EvictionRequest): readonly MountedTurn[] {
  const safeBottom = request.scrollTop - MOUNT_LIMITS.guardRows;
  const prefix: MountedTurn[] = [];
  for (const turn of request.turns) {
    if (!turn.complete) break;
    if (turn.turnId === request.activeTurnId) break;
    if (turn.top + turn.height >= safeBottom) break;
    prefix.push(turn);
  }
  // Leaving the newest Turn in the prefix would be the last one detached; the check above
  // already prevents evicting everything for every realistic document.
  return prefix;
}

function recomputeAfter(stats: MountStats, batch: readonly MountedTurn[]): MountStats {
  let cards = stats.cards;
  let lines = stats.lines;
  let turns = stats.turns;
  for (const turn of batch) {
    cards -= turn.cards;
    lines -= turn.height;
    if (turn.complete) turns -= 1;
  }
  return { turns: Math.max(0, turns), cards: Math.max(0, cards), lines: Math.max(0, lines) };
}

/**
 * Slice sizes for one cold mount: a single macrotask must never first-instantiate more than
 * `syncMountCards`, and anything larger is mounted `sliceCards` at a time across
 * `setTimeout(…, 0)` macrotasks (spec §1.1). Returns the number of cards per slice.
 */
export function planMountSlices(cardCount: number): readonly number[] {
  const total = Math.max(0, Math.floor(cardCount));
  if (total === 0) return [];
  if (total <= MOUNT_LIMITS.syncMountCards) return [total];
  const slices: number[] = [];
  for (let remaining = total; remaining > 0; remaining -= MOUNT_LIMITS.sliceCards) {
    slices.push(Math.min(MOUNT_LIMITS.sliceCards, remaining));
  }
  return slices;
}