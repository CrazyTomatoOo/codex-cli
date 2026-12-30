import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FORCE_FOLLOW_REASONS,
  captureScrollAnchor,
  restoreScrollAnchor,
  scrollTopAfterHeightChange,
  scrollTopAfterTopInsertion,
  shouldForceFollow,
  type CardSpan,
} from "../src/ui/scroll-anchor.js";

const span = (id: string, top: number, height: number): CardSpan => ({ id, top, height });

describe("captureScrollAnchor", () => {
  it("anchors on the first partially visible card and records the in-card offset", () => {
    const cards = [span("a", 0, 50), span("b", 50, 40), span("c", 90, 30)];
    const anchor = captureScrollAnchor(100, cards);

    assert.deepEqual(anchor, { itemId: "c", inCardOffset: 10, scrollTop: 100 });
  });

  it("anchors the card that starts exactly at the viewport top", () => {
    const cards = [span("a", 0, 50), span("b", 50, 40)];
    assert.deepEqual(captureScrollAnchor(50, cards), { itemId: "b", inCardOffset: 0, scrollTop: 50 });
  });

  it("returns undefined when the viewport is below every card", () => {
    assert.equal(captureScrollAnchor(200, [span("a", 0, 50)]), undefined);
    assert.equal(captureScrollAnchor(0, []), undefined);
  });
});

describe("restoreScrollAnchor", () => {
  it("rescrolls to the same card and offset after a global reflow", () => {
    const anchor = { itemId: "c", inCardOffset: 10, scrollTop: 100 };
    const reflowed = [span("a", 0, 60), span("b", 60, 50), span("c", 110, 30)];

    assert.equal(restoreScrollAnchor(anchor, reflowed), 120);
  });

  it("falls back to the old scroll position when the anchored card disappeared", () => {
    const anchor = { itemId: "removed", inCardOffset: 10, scrollTop: 100 };
    assert.equal(restoreScrollAnchor(anchor, [span("a", 0, 60)]), 100);
  });

  it("never returns a negative scroll offset", () => {
    const anchor = { itemId: "a", inCardOffset: -40, scrollTop: 10 };
    assert.equal(restoreScrollAnchor(anchor, [span("a", 0, 50)]), 0);
  });
});

describe("local height changes", () => {
  it("compensates a card above the viewport by exactly its height delta", () => {
    assert.equal(scrollTopAfterHeightChange({ scrollTop: 100, cardTop: 40, deltaHeight: 12 }), 112);
    assert.equal(scrollTopAfterHeightChange({ scrollTop: 100, cardTop: 40, deltaHeight: -8 }), 92);
  });

  it("leaves the viewport alone when the change happens at or below the top edge", () => {
    assert.equal(scrollTopAfterHeightChange({ scrollTop: 100, cardTop: 100, deltaHeight: 12 }), 100);
    assert.equal(scrollTopAfterHeightChange({ scrollTop: 100, cardTop: 160, deltaHeight: 12 }), 100);
  });

  it("compensates a top insertion by the inserted line count", () => {
    assert.equal(scrollTopAfterTopInsertion(100, 5), 105);
    assert.equal(scrollTopAfterTopInsertion(0, 5), 5);
  });
});

describe("force-follow whitelist", () => {
  it("contains exactly the four spec-approved reasons", () => {
    assert.deepEqual([...FORCE_FOLLOW_REASONS].sort(), [
      "collapsed-history-jump-to-latest",
      "scroll-to-latest",
      "session-restore",
      "user-turn-start",
    ]);
  });

  it("only force-follows for whitelisted reasons", () => {
    assert.equal(shouldForceFollow("user-turn-start"), true);
    assert.equal(shouldForceFollow("scroll-to-latest"), true);
    assert.equal(shouldForceFollow("session-restore"), true);
    assert.equal(shouldForceFollow("collapsed-history-jump-to-latest"), true);
    assert.equal(shouldForceFollow("streaming-delta"), false);
    assert.equal(shouldForceFollow("steer"), false);
    assert.equal(shouldForceFollow("reconnect-reconcile"), false);
  });
});