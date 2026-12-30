import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  accumulateCardSpans,
  runAnchoredChange,
  type CardSpan,
  type ScrollPortLike,
} from "../src/ui/scroll-anchor.js";

/**
 * One "capture anchor → mutate → restore anchor" helper for every height-changing local
 * action (`performance-and-windowing.md` §3.1). The app must never hand-roll `scrollTop`
 * arithmetic per feature: card pin toggles, top page inserts, density / `card_style`
 * switches and mount-window eviction all go through this seam.
 */

interface RecordingScroll extends ScrollPortLike {
  readonly top: number;
  readonly calls: { position: number; disableFollow: boolean | undefined }[];
}

function recordingScroll(scrollTop: number): RecordingScroll {
  let top = scrollTop;
  const calls: { position: number; disableFollow: boolean | undefined }[] = [];
  return {
    get top() {
      return top;
    },
    get scrollTop() {
      return top;
    },
    scrollTo(position: number, options?: { disableFollow?: boolean }): void {
      calls.push({ position, disableFollow: options?.disableFollow });
      top = Math.max(0, position);
    },
    calls,
  };
}

const span = (id: string, top: number, height: number): CardSpan => ({ id, top, height });

describe("runAnchoredChange", () => {
  it("runs the mutation and leaves scrollTop alone for a below-viewport change", () => {
    const scroll = recordingScroll(100);
    const result = runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "below-viewport" },
      mutate: () => "done",
    });

    assert.equal(result, "done", "the mutation's value is returned");
    assert.deepEqual(scroll.calls, [], "nothing under the viewport may move the reader");
  });

  it("compensates a top insertion by the inserted line count", () => {
    const scroll = recordingScroll(100);
    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "top-insertion", addedLines: 12 },
      mutate: () => {},
    });

    assert.deepEqual(scroll.calls, [{ position: 112, disableFollow: true }]);
  });

  it("compensates a top removal by the removed line count, clamped at zero", () => {
    const scroll = recordingScroll(500);
    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "top-removal", removedLines: 180 },
      mutate: () => {},
    });
    assert.deepEqual(scroll.calls, [{ position: 320, disableFollow: true }]);

    const nearTop = recordingScroll(40);
    runAnchoredChange({
      scroll: nearTop,
      followingEnd: false,
      change: { kind: "top-removal", removedLines: 180 },
      mutate: () => {},
    });
    assert.deepEqual(nearTop.calls, [{ position: 0, disableFollow: true }], "never scrolls negative");
  });

  it("restores a global relayout by the anchored card's new row plus in-card offset", () => {
    const scroll = recordingScroll(100);
    // `c` is the anchor: its top 110 sits 10 rows below scrollTop 100.
    const before = [span("a", 0, 50), span("b", 50, 50), span("c", 110, 30)];
    // The density switch reflows every card: `c` now starts 20 rows lower.
    const after = [span("a", 0, 70), span("b", 70, 60), span("c", 130, 30)];

    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "relayout" },
      cardsBefore: before,
      cardsAfter: after,
      mutate: () => {},
    });

    assert.deepEqual(scroll.calls, [{ position: 120, disableFollow: true }]);
    assert.equal(scroll.top, 120);
  });

  it("compensates a card above the viewport that changed height by its delta", () => {
    const scroll = recordingScroll(100);
    // `a` sits above the viewport and grew by 10 rows; `c` is the anchor (top 110, offset -10).
    const before = [span("a", 0, 50), span("b", 50, 60), span("c", 110, 30)];
    const after = [span("a", 0, 60), span("b", 60, 60), span("c", 120, 30)];

    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "card-height-change" },
      cardsBefore: before,
      cardsAfter: after,
      mutate: () => {},
    });

    assert.deepEqual(scroll.calls, [{ position: 110, disableFollow: true }]);
  });

  it("does not move the viewport for a change at or below its top edge", () => {
    const scroll = recordingScroll(100);
    const before = [span("a", 0, 50), span("b", 50, 50)];
    const after = [span("a", 0, 50), span("b", 50, 60)];

    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "card-height-change" },
      cardsBefore: before,
      cardsAfter: after,
      mutate: () => {},
    });

    assert.deepEqual(scroll.calls, [{ position: 100, disableFollow: true }]);
  });

  it("keeps the old position when the anchored card was evicted", () => {
    const scroll = recordingScroll(100);
    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "relayout" },
      cardsBefore: [span("a", 0, 60), span("gone", 60, 40)],
      cardsAfter: [span("a", 0, 60)],
      mutate: () => {},
    });

    assert.deepEqual(scroll.calls, [{ position: 100, disableFollow: true }], "never jump to the bottom");
  });

  it("never touches scrollTop while following the end (native follow: end owns it)", () => {
    const scroll = recordingScroll(980);
    let mutated = 0;

    runAnchoredChange({
      scroll,
      followingEnd: true,
      change: { kind: "top-insertion", addedLines: 400 },
      mutate: () => {
        mutated += 1;
      },
    });

    assert.equal(mutated, 1);
    assert.deepEqual(scroll.calls, [], "no manual scrollToEnd; the ScrollView pins itself at the end");
  });

  it("captures the anchor before mutating", () => {
    const scroll = recordingScroll(100);
    const before = [span("a", 0, 60), span("b", 60, 40)];
    const after = [span("a", 0, 60), span("b", 60, 40)];
    let capturedDuringMutation = false;

    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "relayout" },
      cardsBefore: before,
      cardsAfter: after,
      mutate: () => {
        capturedDuringMutation = scroll.calls.length === 0;
      },
    });

    assert.equal(capturedDuringMutation, true, "scrollTo happens after the mutation returns");
  });

  it("never scrolls to a negative position", () => {
    const scroll = recordingScroll(0);
    runAnchoredChange({
      scroll,
      followingEnd: false,
      change: { kind: "top-insertion", addedLines: 0 },
      mutate: () => {},
    });
    assert.deepEqual(scroll.calls, [{ position: 0, disableFollow: true }]);
  });
});

describe("accumulateCardSpans", () => {
  it("records the row where each card starts and skips spacers", () => {
    const components = [
      { component: { render: () => ["", ""] }, itemId: "first" },
      { component: { render: () => [""] } },
      { component: { render: () => ["", "", ""] }, itemId: "second" },
    ];
    const spans = accumulateCardSpans(components, 80);

    assert.deepEqual(spans, [
      { id: "first", top: 0, height: 2 },
      { id: "second", top: 3, height: 3 },
    ]);
  });
});