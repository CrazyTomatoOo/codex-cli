import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MOUNT_LIMITS,
  exceedsSoftLimit,
  isReadingAboveFold,
  mountStats,
  planEviction,
  planMountSlices,
  type MountedTurn,
} from "../src/ui/mount-window.js";

/**
 * Ticket #26 mount window (`performance-and-windowing.md` §2.2-§2.3).
 *
 * Pure policy: the app owns the effects (removing components, compensating `scrollTop`),
 * this module owns *which* Turns may be evicted and *when*. Keeping it pure is what makes
 * the "never evict the active Turn / never touch the viewport" rules testable without a
 * terminal.
 */

const turn = (
  turnId: string,
  index: number,
  overrides: Partial<MountedTurn> = {},
): MountedTurn => ({
  turnId,
  top: index * 100,
  height: 100,
  cards: 6,
  complete: true,
  ...overrides,
});

/** `count` complete turns of 100 rows each; the viewport sits at the bottom by default. */
function turns(count: number): MountedTurn[] {
  return Array.from({ length: count }, (_, index) => turn(`t${String(index)}`, index));
}

const atBottom = (count: number) => ({
  scrollTop: count * 100 - 24,
  followingEnd: true,
  viewportHeight: 24,
  documentLines: count * 100,
});

describe("mount stats and the three soft limits", () => {
  it("counts complete mounted turns, card components and visual lines", () => {
    const stats = mountStats([turn("a", 0, { cards: 6 }), turn("b", 1, { cards: 4 }), turn("c", 2, { cards: 1, complete: false })]);
    assert.deepEqual(stats, { turns: 2, cards: 11, lines: 300 });
  });

  it("triggers on any one of turns > 300, cards > 2500 or lines > 60 000", () => {
    assert.equal(MOUNT_LIMITS.turns, 300);
    assert.equal(MOUNT_LIMITS.cards, 2500);
    assert.equal(MOUNT_LIMITS.lines, 60_000);
    assert.equal(MOUNT_LIMITS.hardCards, 5000);
    assert.equal(MOUNT_LIMITS.batchTurns, 50);
    assert.equal(MOUNT_LIMITS.expandTurns, 20);
    assert.equal(MOUNT_LIMITS.guardRows, 200);

    assert.equal(exceedsSoftLimit({ turns: 300, cards: 1, lines: 1 }), false);
    assert.equal(exceedsSoftLimit({ turns: 301, cards: 1, lines: 1 }), true);
    assert.equal(exceedsSoftLimit({ turns: 1, cards: 2501, lines: 1 }), true);
    assert.equal(exceedsSoftLimit({ turns: 1, cards: 1, lines: 60_001 }), true);
  });
});

describe("reading-protection period", () => {
  it("is active only when not following the end and more than three screens above the bottom", () => {
    // 1000 lines, viewport 24 → three screens = 72 rows of slack below the viewport, so the
    // protection starts once fewer than 72 rows remain under `scrollTop + viewportHeight`.
    assert.equal(isReadingAboveFold({ followingEnd: true, scrollTop: 100, documentLines: 1000, viewportHeight: 24 }), false);
    assert.equal(isReadingAboveFold({ followingEnd: false, scrollTop: 904, documentLines: 1000, viewportHeight: 24 }), false);
    assert.equal(isReadingAboveFold({ followingEnd: false, scrollTop: 800, documentLines: 1000, viewportHeight: 24 }), true);
    assert.equal(isReadingAboveFold({ followingEnd: false, scrollTop: 903, documentLines: 1000, viewportHeight: 24 }), true);
  });
});

describe("planEviction", () => {
  it("does nothing below the soft limits", () => {
    const mounted = turns(20);
    const planned = planEviction({
      turns: mounted,
      stats: mountStats(mounted),
      activeTurnId: "t19",
      ...atBottom(20),
    });
    assert.deepEqual(planned, []);
  });

  it("evicts whole 50-turn batches from the top until under the soft limit", () => {
    // 401 mounted turns: 50 would leave 351 > 300, so three batches are needed.
    const mounted = turns(401);
    const planned = planEviction({
      turns: mounted,
      stats: mountStats(mounted),
      activeTurnId: "t400",
      ...atBottom(401),
    });
    assert.equal(planned.length, 150);
    assert.equal(planned[0], "t0");
    assert.equal(planned.at(-1), "t149");
  });

  it("evicts several batches when one does not get under the limit", () => {
    // 900 turns: needs 600 evicted in 12 batches of 50 to reach 300 mounted.
    const mounted = turns(900);
    const planned = planEviction({
      turns: mounted,
      stats: mountStats(mounted),
      activeTurnId: "t899",
      ...atBottom(900),
    });
    assert.equal(planned.length, 600);
    assert.equal(planned.at(-1), "t599");
  });

  it("never evicts the active Turn, an incomplete Turn, or anything near the viewport", () => {
    const mounted = [
      turn("active", 0), // active: untouchable even though it is the oldest
      turn("running", 1, { complete: false }),
      turn("near", 2), // bottom at 300; scrollTop 280 → inside the 200-row guard
      ...Array.from({ length: 400 }, (_, index) => turn(`n${String(index)}`, index + 3)),
    ];
    const planned = planEviction({
      turns: mounted,
      stats: mountStats(mounted),
      activeTurnId: "active",
      scrollTop: 280,
      followingEnd: false,
      viewportHeight: 24,
      documentLines: 403 * 100,
    });
    assert.deepEqual(planned, []);
  });

  it("suspends soft eviction while the reader is above the fold", () => {
    const mounted = turns(400);
    const stats = mountStats(mounted);
    const planned = planEviction({
      turns: mounted,
      stats,
      activeTurnId: "t399",
      scrollTop: 2_000,
      followingEnd: false,
      viewportHeight: 24,
      documentLines: 400 * 100,
    });
    assert.equal(isReadingAboveFold({ followingEnd: false, scrollTop: 2_000, documentLines: 40_000, viewportHeight: 24 }), true);
    assert.deepEqual(planned, [], "temporary overflow is allowed while reading above the fold");
  });

  it("forces one hard-cap batch while reading above the fold when >5000 cards are mounted", () => {
    const mounted = turns(900); // 900 × 6 cards = 5400 cards > hard cap 5000
    const stats = mountStats(mounted);
    assert.equal(stats.cards, 5400);
    const planned = planEviction({
      turns: mounted,
      stats,
      activeTurnId: "t899",
      // 6000 rows of reading above the fold: 57 turns sit beyond the 200-row guard.
      scrollTop: 6_000,
      followingEnd: false,
      viewportHeight: 24,
      documentLines: 900 * 100,
    });
    assert.equal(planned.length, 50, "the hard cap evicts exactly one batch");
    assert.equal(planned[0], "t0");
  });

  it("stops the hard-cap batch at the 200-row guard", () => {
    const mounted = turns(900);
    const planned = planEviction({
      turns: mounted,
      stats: mountStats(mounted),
      activeTurnId: "t899",
      // only turn 0 sits entirely above scrollTop - 200 = 180
      scrollTop: 380,
      followingEnd: false,
      viewportHeight: 24,
      documentLines: 900 * 100,
    });
    assert.deepEqual(planned, ["t0"]);
  });

  it("never evicts every mounted Turn", () => {
    // Both turns are complete and far above the viewport, but detaching both would leave an
    // empty document with no anchor for the next frame.
    const mounted = turns(2);
    const planned = planEviction({
      turns: mounted,
      stats: { turns: 301, cards: 2501, lines: 60_001 },
      activeTurnId: null,
      scrollTop: 500,
      followingEnd: true,
      viewportHeight: 24,
      documentLines: 600,
    });
    assert.deepEqual(planned, [], "an empty document would lose its scroll anchor");
  });
});

describe("cold-mount slicing", () => {
  it("never puts more than 150 first-time cards in one macrotask", () => {
    assert.equal(MOUNT_LIMITS.syncMountCards, 300);
    assert.equal(MOUNT_LIMITS.sliceCards, 150);
    assert.deepEqual(planMountSlices(0), []);
    assert.deepEqual(planMountSlices(1), [1]);
    assert.deepEqual(planMountSlices(299), [299], "under the synchronous limit stays one slice");
    assert.deepEqual(planMountSlices(300), [300], "exactly 300 cards is still one macrotask");
    assert.deepEqual(planMountSlices(301), [150, 150, 1], "over 300 splits into 150-card slices");
    const slices = planMountSlices(1000);
    assert.equal(slices.length, 7);
    assert.equal(slices.reduce((total, value) => total + value, 0), 1000);
    for (const slice of slices) assert.ok(slice <= MOUNT_LIMITS.sliceCards);
  });
});