import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { setCapabilities, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PNG } from "pngjs";

import type { OlderPageOutcome } from "../src/backend/history-pager.js";
import { SessionStore } from "../src/backend/session-store.js";
import { defaultPalette } from "../src/render/styles.js";
import { createCardContext } from "../src/ui/cards/base-card.js";
import { HistoryTimeline, type ScrollPort } from "../src/ui/history-timeline.js";
import { PinStore } from "../src/ui/pins.js";

const WIDTH = 80;
const SPINNERS = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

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

function makeTimeline(store: SessionStore, pager: StubPager, scroll = new FakeScroll()): HistoryTimeline {
  return new HistoryTimeline({
    store,
    pager,
    palette: defaultPalette,
    scroll: () => scroll,
    requestRender: () => {},
    toast: () => {},
  });
}

const text = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line)).join("\n");

describe("HistoryTimeline settled rendering", () => {
  it("renders restored turns without spinners and marks unfinished interrupted items", () => {
    const store = new SessionStore({ threadId: "thread-1", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-1",
          status: "interrupted",
          error: { message: "cancelled by user" },
          itemsView: "full",
          items: [
            {
              type: "userMessage",
              id: "u1",
              clientId: null,
              content: [{ type: "text", text: "run the tests", text_elements: [] }],
            },
            {
              type: "reasoning",
              id: "r1",
              summary: ["looked at the test output"],
              content: [],
              completedAtMs: 1_000,
            },
            {
              type: "commandExecution",
              id: "c1",
              command: "npm test",
              cwd: "/tmp",
              status: "inProgress",
              aggregatedOutput: "running...\n1 failing",
              exitCode: null,
              durationMs: null,
              completedAtMs: null,
            },
            {
              type: "agentMessage",
              id: "a1",
              text: "The tests are failing because of a timeout.",
              completedAtMs: 2_000,
            },
          ],
        },
      ],
      null,
    );

    const rendered = makeTimeline(store, new StubPager()).render(WIDTH);
    const screen = text(rendered);

    assert.equal(SPINNERS.test(screen), false, "history never shows a running spinner");
    assert.match(screen, /run the tests/);
    assert.match(screen, /npm test/);
    assert.match(screen, /1 failing/);
    assert.match(screen, /已中断/);
    assert.match(screen, /The tests are failing/);
    assert.match(screen, /Turn 已中断/);
    assert.match(screen, /已到会话开头/);

    for (const line of rendered) {
      assert.ok(visibleWidthSafe(line) <= WIDTH, `line stays within ${WIDTH} columns`);
    }
  });

  it("renders failed turns and structured items settled", () => {
    const store = new SessionStore({ threadId: "thread-1", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-2",
          status: "failed",
          itemsView: "full",
          error: { message: "provider returned 401" },
          items: [
            {
              type: "fileChange",
              id: "f1",
              status: "completed",
              changes: [
                { path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "+added\n-removed" },
                { path: "src/b.ts", kind: { type: "add", move_path: null }, diff: "hello" },
              ],
            },
            {
              type: "mcpToolCall",
              id: "m1",
              server: "filesystem",
              tool: "read_file",
              status: "failed",
              arguments: { path: "x" },
              result: null,
              error: { message: "no such file" },
              durationMs: 7,
            },
            {
              type: "webSearch",
              id: "w1",
              query: "pi-tui scrollview",
              action: { type: "search" },
              results: [{ title: "one" }, { title: "two" }],
            },
            { type: "contextCompaction", id: "cc1" },
          ],
        },
      ],
      null,
    );

    const rendered = makeTimeline(store, new StubPager()).render(WIDTH);
    const screen = text(rendered);

    assert.match(screen, /修改 2 个文件/);
    assert.match(screen, /src\/a\.ts/);
    assert.match(screen, /- removed/, "restored fileChanges render the real diff rows, not settled stats");
    assert.match(screen, /A src\/b\.ts \+1 .*新增文件/);
    assert.match(screen, /filesystem\/read_file/);
    assert.match(screen, /pi-tui scrollview/);
    assert.match(screen, /上下文已压缩/);
    assert.match(screen, /Turn 失败/);
    assert.match(screen, /provider returned 401/);
    assert.equal(SPINNERS.test(screen), false);
  });
});

function visibleWidthSafe(line: string): number {
  // stripTerminalSequences removes ANSI; count CJK as 2 by using pi-tui's visibleWidth.
  // Imported lazily through the package in the assertion above.
  return visibleWidth(line);
}

function deferredOutcome(): { promise: Promise<OlderPageOutcome>; resolve: (outcome: OlderPageOutcome) => void } {
  let resolve!: (outcome: OlderPageOutcome) => void;
  const promise = new Promise<OlderPageOutcome>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function restoredStore(marker = "NEWER", nextCursor: string | null = "cursor-1"): SessionStore {
  const store = new SessionStore({ threadId: "thread-1", historyMode: "paginated" });
  store.replaceHistory(
    [
      {
        id: "turn-2",
        status: "completed",
        itemsView: "full",
        items: [
          {
            type: "userMessage",
            id: "u2",
            clientId: null,
            content: [{ type: "text", text: marker, text_elements: [] }],
          },
        ],
      },
    ],
    nextCursor,
  );
  return store;
}

const lineText = (line: string): string => stripTerminalSequences(line);

describe("HistoryTimeline top entry and paging", () => {
  it("offers load-earlier, a dim no-more state, a retry entry and a dim loading line", async () => {
    const store = restoredStore("NEWER", "cursor-1");
    const scroll = new FakeScroll();
    const pager = new StubPager();
    pager.canLoadOlder = true;
    const timeline = makeTimeline(store, pager, scroll);

    assert.match(text(timeline.render(WIDTH)), /\[加载更早 5 轮\]/);

    const deferred = deferredOutcome();
    pager.loadOlderPage = () => {
      pager.calls += 1;
      return deferred.promise;
    };
    const loading = timeline.loadOlder();
    const loadingScreen = text(timeline.render(WIDTH));
    assert.match(loadingScreen, /正在加载更早的历史/);
    assert.match(loadingScreen, /\[加载更早 5 轮\]/, "the clickable entry stays available");

    store.setNextCursor(null);
    deferred.resolve({ kind: "page", turns: store.turns, nextCursor: null });
    await loading;
    assert.equal(timeline.isLoadingMore, false);
    assert.match(text(timeline.render(WIDTH)), /已到会话开头/);

    // Failure keeps the entry clickable and turns it into a retry.
    store.setNextCursor("cursor-2");
    pager.canLoadOlder = true;
    pager.loadOlderPage = () => Promise.resolve({ kind: "error", message: "network down" });
    await timeline.loadOlder();
    assert.equal(timeline.loadFailed, true);
    assert.match(text(timeline.render(WIDTH)), /\[重试加载\]/);
  });

  it("prefetches only below 24 rows, with a cursor and no request in flight", async () => {
    const store = restoredStore("NEWER", "cursor-1");
    const scroll = new FakeScroll();
    const pager = new StubPager();
    pager.canLoadOlder = true;
    const deferred = deferredOutcome();
    pager.loadOlderPage = () => {
      pager.calls += 1;
      return deferred.promise;
    };
    const timeline = makeTimeline(store, pager, scroll);

    assert.equal(timeline.maybePrefetch(24), false, "24 is not below the threshold");
    assert.equal(pager.calls, 0);

    assert.equal(timeline.maybePrefetch(23), true);
    assert.equal(pager.calls, 1);
    assert.equal(timeline.maybePrefetch(0), false, "a request is already in flight");

    deferred.resolve({ kind: "page", turns: store.turns, nextCursor: null });
    await Promise.resolve();
    await Promise.resolve();

    pager.canLoadOlder = false;
    assert.equal(timeline.maybePrefetch(0), false, "no cursor means no request");
  });

  it("prepends older turns and compensates scrollTop by the exact added visual lines", async () => {
    const store = restoredStore("NEWEST", "cursor-1");
    const olderTurn = {
      id: "turn-1",
      status: "completed",
      itemsView: "full",
      items: [
        {
          type: "userMessage",
          id: "u1",
          clientId: null,
          content: [{ type: "text", text: "OLDEST", text_elements: [] }],
        },
      ],
    };
    const pager = new StubPager();
    pager.canLoadOlder = true;
    pager.loadOlderPage = () => {
      store.prependHistory([olderTurn], null);
      return Promise.resolve({ kind: "page", turns: store.turns, nextCursor: null });
    };

    const scroll = new FakeScroll();
    scroll.scrollTop = 30;
    const timeline = makeTimeline(store, pager, scroll);

    const before = timeline.render(WIDTH);
    const anchorBefore = before.findIndex((line) => lineText(line).includes("NEWEST"));
    assert.ok(anchorBefore >= 0);

    await timeline.loadOlder();

    const after = timeline.render(WIDTH);
    const anchorAfter = after.findIndex((line) => lineText(line).includes("NEWEST"));
    const addedLines = anchorAfter - anchorBefore;
    assert.ok(addedLines > 0, "the older turn added rendered rows above the anchor");
    assert.deepEqual(scroll.calls, [{ position: 30 + addedLines, options: { disableFollow: true } }]);
    assert.equal(scroll.scrollTop, 30 + addedLines);
    assert.equal(text(after).indexOf("OLDEST") < text(after).indexOf("NEWEST"), true);
  });

  it("loads older turns when the top entry is clicked", async () => {
    const store = restoredStore();
    const scroll = new FakeScroll();
    const pager = new StubPager();
    pager.canLoadOlder = true;
    const deferred = deferredOutcome();
    pager.loadOlderPage = () => {
      pager.calls += 1;
      return deferred.promise;
    };
    const timeline = makeTimeline(store, pager, scroll);
    timeline.render(WIDTH);

    const handled = timeline.handleMouse({ type: "click", button: "left", y: 0 } as never);
    assert.deepEqual(handled, { handled: true });
    assert.equal(pager.calls, 1);

    deferred.resolve({ kind: "no-more" });
    await Promise.resolve();
  });
});

describe("HistoryTimeline restored cards are interactive (H1/D1)", () => {
  const LONG_OUTPUT = Array.from({ length: 60 }, (_, index) => `✓ test/case-${String(index)}.test.ts (12ms)`).join("\n");

  function commandStore(): SessionStore {
    const store = new SessionStore({ threadId: "thread-card", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-1",
          status: "completed",
          itemsView: "full",
          items: [
            {
              type: "commandExecution",
              id: "c1",
              command: "npm test",
              cwd: "/tmp",
              status: "completed",
              aggregatedOutput: LONG_OUTPUT,
              exitCode: 0,
              durationMs: 1_200,
            },
          ],
        },
      ],
      null,
    );
    return store;
  }

  function cardTimeline(store: SessionStore, pins: PinStore): HistoryTimeline {
    return new HistoryTimeline({
      store,
      pager: new StubPager(),
      cardContext: createCardContext({ pins }),
      scroll: () => new FakeScroll(),
      requestRender: () => {},
      toast: () => {},
    });
  }

  it("forwards a header click by row offset, so the restored card toggles its pin and expands", () => {
    const store = commandStore();
    const pins = new PinStore();
    const timeline = cardTimeline(store, pins);

    const before = timeline.render(WIDTH);
    const headerRow = timeline.offsetOfItem("c1", WIDTH);
    assert.ok(headerRow !== undefined && headerRow >= 0, "the card has a document row");

    const result = timeline.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y: headerRow,
      width: WIDTH,
    } as never);

    assert.deepEqual(result, { handled: true }, "the click is forwarded, not swallowed");
    assert.equal(pins.get("c1"), "pinned-open", "the click wrote the manual pin (timeline-layout.md:65)");

    const after = timeline.render(WIDTH);
    assert.ok(after.length > before.length, "the composite render reflects the expanded card");
    assert.match(text(after), /case-59/);
  });

  it("mountedCards exposes every restored BaseCard in document order", () => {
    const store = new SessionStore({ threadId: "thread-mount-cards", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-1",
          status: "completed",
          itemsView: "full",
          items: [
            { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "one", text_elements: [] }] },
            {
              type: "reasoning",
              id: "r1",
              summary: ["thinking"],
              content: [],
              completedAtMs: null,
            },
            {
              type: "commandExecution",
              id: "c1",
              command: "ls",
              cwd: "/tmp",
              status: "completed",
              aggregatedOutput: "a",
              exitCode: 0,
              durationMs: 1,
            },
          ],
        },
      ],
      null,
    );

    const cards = cardTimeline(store, new PinStore()).mountedCards();

    assert.deepEqual(
      cards.map((card) => card.id),
      ["r1", "c1"],
      "only structured cards are selectable, exactly like the live timeline",
    );
  });

  it("re-renders a restored image card once its file read settles (D1)", async () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-history-image-"));
    const path = join(dir, "shot.png");
    const png = new PNG({ width: 80, height: 40 });
    png.data.fill(180);
    await writeFile(path, PNG.sync.write(png));

    const store = new SessionStore({ threadId: "thread-image", historyMode: "paginated" });
    store.replaceHistory(
      [
        {
          id: "turn-1",
          status: "completed",
          itemsView: "full",
          items: [
            {
              type: "userMessage",
              id: "u1",
              clientId: null,
              content: [
                { type: "text", text: "compare", text_elements: [] },
                { type: "localImage", path },
              ],
            },
          ],
        },
      ],
      null,
    );

    const timeline = cardTimeline(store, new PinStore());
    assert.match(text(timeline.render(90)), /正在读取图片…/, "the rebuilt card starts in reading state");

    const deadline = Date.now() + 2_000;
    while (/正在读取图片…/.test(text(timeline.render(90))) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const settled = timeline.render(90);
    assert.doesNotMatch(text(settled), /正在读取图片…/, "the composite view observes the card's async content change");
    assert.match(text(settled), /▀/, "the real thumbnail replaced the loading text");

    await rm(dir, { recursive: true, force: true });
  });
});

describe("HistoryTimeline legacy paging failure (A3)", () => {
  it("reports the legacy failure so the app can offer the thread/fork entry", async () => {
    const store = restoredStore("NEWER", "cursor-1");
    const pager = new StubPager();
    pager.canLoadOlder = true;
    pager.loadOlderPage = () => Promise.resolve({ kind: "legacy-unsupported", message: "thread not loaded" });
    const reported: string[] = [];
    const timeline = new HistoryTimeline({
      store,
      pager,
      scroll: () => new FakeScroll(),
      requestRender: () => {},
      toast: () => {},
      onLegacyPagingFailure: (message) => reported.push(message),
    });

    await timeline.loadOlder();

    assert.deepEqual(reported, ["thread not loaded"]);
    assert.equal(timeline.loadFailed, true, "the retry entry stays available");
  });
});
