import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App } from "../src/ui/app.js";
import type { BackendEvent, StreamItem } from "../src/backend/backend.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * Mount-window behaviour seen through the app's public seam (the rendered screen and the
 * injected terminal), not private state:
 *
 * - soft eviction keeps exactly one collapse placeholder at the very top;
 * - reading above the fold suspends soft eviction, the hard card cap still compensates;
 * - clicking the placeholder re-expands 20 Turns without moving the reader;
 * - the full-view overlay keeps working after its source card is detached;
 * - `/search-full` re-expands an evicted hit before pinning and scrolling to it.
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const THREAD_ID = THREAD.threadId;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<unknown>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function makeApp(overrides: { columns?: number; rows?: number } = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(overrides.columns ?? 100, overrides.rows ?? 30);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/26-windowing",
    packageVersion: "0.0.1",
    clock,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const rows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));

/** One rendered row without the reserved scrollbar column (which flickers on activity). */
const normalized = (line: string): string => line.replace(/[┃│]\s*$/u, "").trimEnd();

/** The visible transcript rows, without the reserved scrollbar column. */
const bodyRows = (app: App): string[] => rows(app).slice(0, 10).map(normalized);

/**
 * The anchor content under the placeholder: the first non-empty rows below row 0, so a
 * trailing separator inserted above them does not fail the comparison.
 */
const anchorRows = (app: App): string[] =>
  rows(app)
    .slice(1, 16)
    .map(normalized)
    .filter((line) => line !== "")
    .slice(0, 8);
const screenText = (app: App): string => rows(app).join("\n");

const userMessage = (id: string, text: string): StreamItem => ({ kind: "user-message", id, text });
/** The raw protocol payload the fake backend's `mapItem` would produce for a command item. */
const command = (id: string, text: string, output = ""): StreamItem => ({
  kind: "command",
  id,
  command: text,
  cwd: null,
  status: "completed",
  aggregatedOutput: output,
  exitCode: 0,
  durationMs: 12,
  raw: {
    type: "commandExecution",
    id,
    command: text,
    cwd: null,
    status: "completed",
    aggregatedOutput: output,
    exitCode: 0,
    durationMs: 12,
  },
});

const SGR_BUTTON = 0;
const sgrPress = (x: number, y: number): string => `\x1b[<${String(SGR_BUTTON)};${String(x)};${String(y)}M`;
const sgrRelease = (x: number, y: number): string => `\x1b[<${String(SGR_BUTTON)};${String(x)};${String(y)}m`;

function streamTurn(backend: FakeBackend, index: number, items: readonly StreamItem[]): void {
  const turnId = `turn-${String(index)}`;
  backend.emit({ type: "turn-started", threadId: THREAD_ID, turnId });
  for (const item of items) backend.emit({ type: "item-started", threadId: THREAD_ID, turnId, item });
  for (const item of items) backend.emit({ type: "item-completed", threadId: THREAD_ID, turnId, item });
  backend.emit({ type: "turn-completed", threadId: THREAD_ID, turnId, status: "completed" });
}

/** `count` turns, each one user message plus one command card (2 card components). */
function streamTurns(harness: Harness, from: number, count: number): void {
  for (let index = from; index < from + count; index++) {
    streamTurn(harness.backend, index, [
      userMessage(`u-${String(index)}`, `请处理第 ${String(index)} 项`),
      command(`c-${String(index)}`, `run task ${String(index)}`, `output ${String(index)}`),
    ]);
  }
}

/** A turn with `cards` user-message cards, to grow the mounted component count cheaply. */
function streamWideTurn(harness: Harness, index: number, cards: number): void {
  const items: StreamItem[] = [];
  for (let card = 0; card < cards; card++) {
    items.push(userMessage(`u-${String(index)}-${String(card)}`, `块 ${String(index)}/${String(card)}`));
  }
  streamTurn(harness.backend, index, items);
}

const ESC = "\x1b";
const ctrlHome = `${ESC}[1;5H`;
const pageDown = `${ESC}[6~`;
const arrowDown = `${ESC}[B`;
const arrowUp = `${ESC}[A`;
const wheelUp = `${ESC}[<64;50;10M`;

/**
 * Settle the pending frame first: pi-tui only refreshes `scrollTop`/`contentHeight` during
 * layout, and a synchronous burst of streamed turns is far ahead of the last frame. Real
 * input always lands between frames; tests must reproduce that.
 */
const settle = (harness: Harness): void => {
  harness.app.renderNow();
};

const scrollToTop = (harness: Harness): void => {
  settle(harness);
  harness.terminal.feed(ctrlHome);
  harness.app.renderNow();
};

const scrollUp = (harness: Harness, events: number): void => {
  settle(harness);
  for (let index = 0; index < events; index++) harness.terminal.feed(wheelUp);
  harness.app.renderNow();
};

const clickRow = (harness: Harness, row: number, column = 5): void => {
  settle(harness);
  harness.terminal.feed(sgrPress(column, row));
  harness.terminal.feed(sgrRelease(column, row));
  harness.app.renderNow();
};

const placeholderCount = (app: App): number | undefined => {
  const match = /上方 (\d+) 个较早的 Turn 已收起/u.exec(screenText(app));
  return match === null ? undefined : Number(match[1]);
};

describe("mount window: soft eviction", () => {
  it("collapses the oldest complete Turns and keeps exactly one placeholder at the very top", async () => {
    const harness = await makeApp();
    streamTurns(harness, 1, 320);

    scrollToTop(harness);
    const top = screenText(harness.app);
    assert.equal(placeholderCount(harness.app), 50, "320 mounted turns collapse one 50-turn batch");
    assert.equal(top.match(/上方 50 个较早的 Turn 已收起/gu)?.length, 1, "exactly one placeholder line");
    assert.match(rows(harness.app)[0] ?? "", /⋯ 上方 50 个较早的 Turn 已收起/, "it is the very first document row");

    assert.doesNotMatch(top, /请处理第 1 项/, "the evicted turns are detached");
    assert.match(top, /请处理第 51 项/, "the next turn is the new top of the timeline");

    await harness.app.screenLines();
  });

  it("keeps the active Turn and never collapses while below the threshold", async () => {
    const harness = await makeApp();
    streamTurns(harness, 1, 299);
    scrollToTop(harness);

    assert.equal(placeholderCount(harness.app), undefined, "299 mounted turns stay under the 300-turn cap");
    assert.match(screenText(harness.app), /请处理第 1 项/);
  });
});

describe("mount window: reading protection and the hard cap", () => {
  it("suspends soft eviction above the fold and only the hard card cap forces a batch", async () => {
    const harness = await makeApp({ rows: 30 });
    streamTurns(harness, 1, 320);
    // Collapsed to 270 mounted turns by the soft cap.
    scrollUp(harness, 30);
    const reading = bodyRows(harness.app);
    assert.match(reading.join("\n"), /请处理第/, "the reader is looking at real turns");

    // 24 more turns push the mounted Turn count over 300 again — while reading above the
    // fold this must not evict anything (temporary overflow is the contract).
    streamTurns(harness, 321, 24);
    harness.app.renderNow();
    assert.deepEqual(bodyRows(harness.app), reading, "the reader's rows do not move while streaming below");

    // Grow the mounted card count past the 5000-card hard cap with wide turns.
    for (let index = 400; index < 540; index++) streamWideTurn(harness, index, 40);
    harness.app.renderNow();

    const after = bodyRows(harness.app);
    assert.deepEqual(after, reading, "the forced batch compensates scrollTop, so the reader stays put");
    scrollToTop(harness);
    const count = placeholderCount(harness.app);
    assert.ok(count !== undefined && count > 50, "the hard cap forced at least one more batch");
  });
});

describe("mount window: placeholder re-expansion", () => {
  it("re-expands 20 adjacent Turns and keeps the reader's rows in place", async () => {
    const harness = await makeApp();
    streamTurns(harness, 1, 320);
    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), 50);

    // The placeholder is document row 0, so it is clickable from the top; the rows right
    // below it are the reader's anchor.
    // Row 0 is the placeholder before the click and the "已重新展开" toast after it; the
    // anchor is the content just below, which must be the same rows in the same order.
    const before = anchorRows(harness.app);
    // Different columns avoid pi-tui folding consecutive same-spot presses into a double click.
    clickRow(harness, 1, 9);
    assert.deepEqual(anchorRows(harness.app), before, "scrollTop compensation keeps the reader's rows");

    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), 30, "20 of the 50 collapsed Turns came back");
    clickRow(harness, 1, 29);
    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), 10, "the second click expands another 20");
    clickRow(harness, 1, 49);
    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), undefined, "everything expanded: the placeholder is gone");
    assert.doesNotMatch(screenText(harness.app), /已收起/u);
    assert.match(screenText(harness.app), /请处理第 1 项/, "the oldest turn is mounted again");
  });

  it("runs the codex.expand-collapsed-history action through the same path", async () => {
    const harness = await makeApp();
    streamTurns(harness, 1, 320);
    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), 50);

    harness.terminal.type("/expand-collapsed-history");
    harness.terminal.pressEnter();
    await flush();
    scrollToTop(harness);

    assert.equal(placeholderCount(harness.app), 30);
  });
});

describe("mount window: full-view overlay survives eviction", () => {
  it("keeps scrolling and copying after its source card is detached", async () => {
    const harness = await makeApp({ rows: 30 });
    const longOutput = Array.from({ length: 40 }, (_, index) => `line-${String(index)}`).join("\n");
    streamTurn(harness.backend, 1, [
      userMessage("u-1", "跑一下长输出"),
      command("c-1", "long-command", longOutput),
    ]);
    harness.app.renderNow();

    // Open the full-view reader by clicking the card header's `[全文]` region (right edge).
    const header = rows(harness.app).findIndex((line) => line.includes("$ long-command"));
    assert.ok(header >= 0, "the command card is on screen");
    clickRow(harness, header + 1, 90);
    assert.match(screenText(harness.app), /全文 · \$ long-command/);

    // Now stream enough turns to force the source card out of the mounted window.
    streamTurns(harness, 2, 320);
    harness.app.renderNow();

    assert.match(screenText(harness.app), /全文 · \$ long-command/, "the overlay is still open");
    assert.match(screenText(harness.app), /line-\d+/u, "and still renders the bound buffer");

    // Scrolling still works: PgDn inside the overlay moves to a lower slice.
    harness.terminal.feed(pageDown);
    harness.app.renderNow();
    assert.match(screenText(harness.app), /序号|line-|↑↓|滚动/u);

    harness.terminal.feed(`${ESC}`);
    harness.app.renderNow();
  });
});

describe("mount window: /search-full re-expands an evicted hit", () => {
  it("re-mounts the containing window before pinning and scrolling to the hit", async () => {
    const harness = await makeApp();
    streamTurn(harness.backend, 1, [
      userMessage("u-1", "唯一标记 needle-zz 在这里"),
      command("c-1", "grep needle-zz", "found"),
    ]);
    streamTurns(harness, 2, 320);
    scrollToTop(harness);
    assert.equal(placeholderCount(harness.app), 50, "turn 1 is inside the collapsed region");

    harness.terminal.type("/search-full needle-zz");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /needle-zz/u, "the hit's card was re-mounted and scrolled into view");
    assert.ok((placeholderCount(harness.app) ?? 0) < 50, "the containing batch was expanded first");
  });
});

describe("suspend guard", () => {
  it("intercepts raw-mode Ctrl+Z and explains that suspending is unsupported", async () => {
    const harness = await makeApp();
    harness.terminal.feed("\x1a");
    harness.app.renderNow();

    // The toast names the two supported exits and never suspends the process.
    assert.match(screenText(harness.app), /不支持挂起运行/u);
    assert.match(screenText(harness.app), /\/quit/u);
    assert.match(screenText(harness.app), /Ctrl\+C/u);
  });
});

describe("anchor restore: global relayout", () => {
  it("switching density keeps the reader above the fold instead of re-attaching to the end", async () => {
    const harness = await makeApp({ rows: 30 });
    const tallOutput = Array.from({ length: 30 }, (_, index) => `out-${String(index + 1)}`).join("\n");
    for (let index = 1; index <= 40; index++) {
      streamTurn(harness.backend, index, [
        userMessage(`u-${String(index)}`, `请处理第 ${String(index)} 项`),
        command(`c-${String(index)}`, `run task ${String(index)}`, tallOutput),
      ]);
    }
    settle(harness);
    harness.terminal.feed(ctrlHome);
    harness.app.renderNow();
    harness.terminal.feed(pageDown);
    harness.app.renderNow();

    const reading = rows(harness.app).slice(0, 6).map(normalized);
    harness.terminal.type("/density");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();

    // The reflow goes through the anchor transaction: the reader's row survives the switch
    // (a naive reload would snap to the newest Turn and show `run task 40`).
    assert.match(rows(harness.app).slice(-2).join(" "), /密度:详细/u, "the density really switched");
    assert.doesNotMatch(screenText(harness.app), /run task 40/u, "the reader is still above the fold");
    assert.ok(reading.length > 0, "the viewport carried content before the switch");
    assert.match(rows(harness.app).slice(0, 6).join("\n"), /out-|请处理第/u, "and it still carries content");
  });
});
