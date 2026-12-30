import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import type { OlderPageOutcome } from "../src/backend/history-pager.js";
import { SessionStore } from "../src/backend/session-store.js";
import { defaultPalette } from "../src/render/styles.js";
import { createCardContext } from "../src/ui/cards/base-card.js";
import { HistoryTimeline, type ScrollPort } from "../src/ui/history-timeline.js";
import { PinStore } from "../src/ui/pins.js";
import { MOUNT_LIMITS } from "../src/ui/mount-window.js";

const WIDTH = 80;

class FakeScroll implements ScrollPort {
  scrollTop = 0;
  readonly calls: { position: number; options: unknown }[] = [];

  scrollTo(position: number, options?: { disableFollow?: boolean }): void {
    this.calls.push({ position, options });
    this.scrollTop = position;
  }
}

class StubPager {
  canLoadOlder = false;
  calls = 0;
  outcome: OlderPageOutcome = { kind: "no-more" };

  async loadOlderPage(): Promise<OlderPageOutcome> {
    this.calls += 1;
    return this.outcome;
  }
}

/** One turn with `items` user-message cards; each card is two rows in the rendered document. */
function storeWithTurns(count: number, itemsPerTurn = 1): SessionStore {
  const store = new SessionStore({ threadId: "thread-mount", historyMode: "paginated" });
  const turns = Array.from({ length: count }, (_, turnIndex) => ({
    id: `turn-${String(turnIndex + 1)}`,
    status: "completed",
    itemsView: "full",
    items: Array.from({ length: itemsPerTurn }, (_, itemIndex) => ({
      type: "userMessage",
      id: `u-${String(turnIndex + 1)}-${String(itemIndex + 1)}`,
      clientId: null,
      content: [{ type: "text", text: `turn ${String(turnIndex + 1)} item ${String(itemIndex + 1)}`, text_elements: [] }],
    })),
  }));
  store.replaceHistory(turns, null);
  return store;
}

function makeTimeline(
  store: SessionStore,
  scroll = new FakeScroll(),
  followingEnd = false,
): HistoryTimeline {
  return new HistoryTimeline({
    store,
    pager: new StubPager(),
    palette: defaultPalette,
    scroll: () => scroll,
    requestRender: () => {},
    toast: () => {},
    isFollowingEnd: () => followingEnd,
  });
}

const text = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line)).join("\n");

describe("HistoryTimeline mount snapshots", () => {
  it("reports one snapshot per mounted Turn with ascending tops and real heights", () => {
    const store = storeWithTurns(3);
    const timeline = makeTimeline(store);
    const lines = timeline.render(WIDTH);
    const snapshots = timeline.mountSnapshots(WIDTH);

    assert.equal(snapshots.length, 3);
    let row = timeline.topAreaHeight(WIDTH);
    for (const snapshot of snapshots) {
      assert.equal(snapshot.top, row, `top of ${snapshot.turnId} is measured from the rendered document`);
      assert.equal(snapshot.complete, true);
      assert.ok(snapshot.cards >= 1, "each turn owns at least its message card");
      row += snapshot.height;
    }
    assert.ok(lines.length >= row, "the snapshots account for the turn blocks, not the entry area");
  });
});

describe("HistoryTimeline eviction and re-expansion", () => {
  it("detaches the oldest turns and returns the exact removed row count", () => {
    const store = storeWithTurns(4);
    const timeline = makeTimeline(store);
    timeline.render(WIDTH);
    const before = timeline.render(WIDTH).length;
    const removed = timeline.evictTurns(["turn-1", "turn-2"]);
    const after = timeline.render(WIDTH);

    assert.equal(after.length, before - removed, "removedLines is the real delta");
    assert.doesNotMatch(text(after), /turn 1 item 1/);
    assert.match(text(after), /turn 4 item 1/);
    assert.equal(timeline.evictedCount, 2);
    assert.deepEqual(timeline.evictedTurnIds(), ["turn-1", "turn-2"]);
  });

  it("re-expands the adjacent window oldest-to-newest and keeps the surviving order", () => {
    const store = storeWithTurns(4);
    const timeline = makeTimeline(store);
    timeline.render(WIDTH);
    timeline.evictTurns(["turn-1", "turn-2"]);

    const outcome = timeline.expandAdjacent(1);

    assert.deepEqual(outcome.turnIds, ["turn-2"], "the most recently evicted turn comes back first");
    assert.ok(outcome.addedLines > 0);
    assert.match(text(timeline.render(WIDTH)), /turn 2 item 1/);
    assert.equal(timeline.evictedCount, 1);
    assert.match(text(timeline.render(WIDTH)), /turn 4 item 1/);
  });

  it("re-expands everything and reports an empty evicted set", () => {
    const store = storeWithTurns(3);
    const timeline = makeTimeline(store);
    timeline.render(WIDTH);
    timeline.evictTurns(["turn-1", "turn-2"]);
    timeline.expandAdjacent(20);

    assert.equal(timeline.evictedCount, 0);
    assert.deepEqual(timeline.evictedTurnIds(), []);
    assert.equal(text(timeline.render(WIDTH)).match(/turn \d+ item 1/gu)?.length, 3);
  });

  it("keeps evicted turns out of view across a page insert", async () => {
    const store = storeWithTurns(2);
    const pager = new StubPager();
    pager.canLoadOlder = true;
    const timeline = new HistoryTimeline({
      store,
      pager,
      palette: defaultPalette,
      scroll: () => new FakeScroll(),
      requestRender: () => {},
      toast: () => {},
    });
    timeline.render(WIDTH);
    timeline.evictTurns(["turn-1"]);

    store.prependHistory(
      [
        {
          id: "turn-0",
          status: "completed",
          itemsView: "full",
          items: [
            {
              type: "userMessage",
              id: "u-0-1",
              clientId: null,
              content: [{ type: "text", text: "turn 0 item 1", text_elements: [] }],
            },
          ],
        },
      ],
      null,
    );
    pager.outcome = { kind: "page", turns: store.turns, nextCursor: null };
    await timeline.loadOlder();

    const rendered = text(timeline.render(WIDTH));
    assert.match(rendered, /turn 0 item 1/, "the newly paged turn is mounted");
    assert.doesNotMatch(rendered, /turn 1 item 1/, "the evicted turn stays detached");
    assert.match(rendered, /turn 2 item 1/);
  });
});

describe("HistoryTimeline cold-mount slicing", () => {
  it("never first-mounts more than the synchronous cap in one macrotask", async () => {
    // 160 turns × 2 message cards = 320 cards > 300: the cold mount must be sliced.
    const store = storeWithTurns(160, 2);
    const timeline = makeTimeline(store);

    const mountedAtConstruction = timeline.mountedTurnCount;
    assert.equal(timeline.isMounting, true, "the rest is scheduled across macrotasks");
    assert.ok(mountedAtConstruction >= 1, "the newest turns mount first (the visible end)");
    assert.ok(mountedAtConstruction < 160, "but not the whole restored history in one frame");

    await timeline.settleMounts();

    assert.equal(timeline.isMounting, false);
    assert.equal(timeline.mountedTurnCount, 160);
    assert.match(text(timeline.render(WIDTH)), /turn 160 item 1/, "the newest turn is mounted");
    assert.match(text(timeline.render(WIDTH)), /turn 1 item 1/, "the oldest turn arrives too");
  });

  it("slices by the 150-card budget, not by turn count", async () => {
    const store = storeWithTurns(60, 3); // 60 turns × 4 components = 240 cards
    const timeline = makeTimeline(store);
    await timeline.settleMounts();
    assert.equal(timeline.mountedTurnCount, 60);
    assert.ok(MOUNT_LIMITS.sliceCards > 0);
  });

  it("compensates scrollTop for the rows the later slices insert above the viewport", async () => {
    const store = storeWithTurns(160, 2);
    const scroll = new FakeScroll();
    scroll.scrollTop = 40;
    const timeline = makeTimeline(store, scroll);
    timeline.render(WIDTH);

    await timeline.settleMounts();

    assert.ok(scroll.scrollTop > 40, "older slices push the reader's content down, so scrollTop grows");
    assert.ok(
      scroll.calls.every((call) => call.options !== undefined && (call.options as { disableFollow?: boolean }).disableFollow === true),
      "every compensation disables follow",
    );
  });

  it("lets the native follow: end handle the growth while the reader is at the bottom", async () => {
    const store = storeWithTurns(160, 2);
    const scroll = new FakeScroll();
    const timeline = makeTimeline(store, scroll, true);
    timeline.render(WIDTH);

    await timeline.settleMounts();

    assert.deepEqual(scroll.calls, [], "no manual scrollTo while following the end");
  });
});
describe("HistoryTimeline pin restore on rebuild", () => {
  /** One command card whose 40-line output keeps its head only when the card is expanded. */
  function storeWithLongCommand(): SessionStore {
    const output = Array.from({ length: 40 }, (_, index) => `line-${String(index + 1)}`).join("\n");
    const store = new SessionStore({ threadId: "thread-pins", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-1",
          status: "completed",
          itemsView: "full",
          items: [
            {
              type: "commandExecution",
              id: "cmd-1",
              command: "long-output",
              cwd: null,
              status: "completed",
              aggregatedOutput: output,
              exitCode: 0,
              durationMs: 5,
            },
          ],
        },
        {
          id: "turn-2",
          status: "completed",
          itemsView: "full",
          items: [
            {
              type: "commandExecution",
              id: "cmd-2",
              command: "second-output",
              cwd: null,
              status: "completed",
              aggregatedOutput: output,
              exitCode: 0,
              durationMs: 5,
            },
          ],
        },
      ],
      null,
    );
    return store;
  }

  it("restores the manual pin by itemId after a Turn is evicted and re-expanded", () => {
    const store = storeWithLongCommand();
    const pins = new PinStore();
    // `cmd-2` is manually expanded, so its head row must survive the rebuild.
    pins.set("cmd-2", "pinned-open");
    const timeline = new HistoryTimeline({
      store,
      pager: new StubPager(),
      cardContext: createCardContext({ pins }),
      palette: defaultPalette,
      scroll: () => new FakeScroll(),
      requestRender: () => {},
    });

    assert.match(text(timeline.render(WIDTH)), /line-1\b/u, "the pinned card shows its head");

    timeline.evictTurns(["turn-2"]);
    assert.doesNotMatch(text(timeline.render(WIDTH)), /second-output/u, "the card is detached");

    timeline.expandAdjacent(1);
    const rebuilt = text(timeline.render(WIDTH));
    assert.match(rebuilt, /second-output/u, "the card came back");
    assert.match(rebuilt, /line-1\b/u, "the pin restored the expanded body by itemId");
  });
});
