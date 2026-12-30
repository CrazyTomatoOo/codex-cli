import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * The local send queue (`interaction-approvals-steer.md` §4), kept apart from `steer.test.ts`:
 * `GLOSSARY.md` distinguishes 排队输入 (a new Turn after this one) from 插话 (input to the
 * running Turn), so the two features get their own suites (J12).
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(100, 30);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/16-queue",
    packageVersion: "0.0.1",
    clock,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function quit(harness: Harness): Promise<AppExit> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  return harness.exit;
}

/** Feeds a left click (press + release) at a 0-based screen column/row. */
function clickAt(harness: Harness, column: number, row: number): void {
  const x = column + 1;
  const y = row + 1;
  harness.terminal.feed(`\x1b[<0;${String(x)};${String(y)}M`);
  harness.terminal.feed(`\x1b[<0;${String(x)};${String(y)}m`);
}

/** Finds the row and 0-based column of `needle` in the latest frame. */
function locate(app: App, needle: string): { row: number; column: number } {
  const rows = screenRows(app);
  for (let row = 0; row < rows.length; row++) {
    const index = rows[row]!.indexOf(needle);
    if (index >= 0) return { row, column: visibleWidth(rows[row]!.slice(0, index)) };
  }
  throw new Error(`text not found in frame: ${needle}`);
}

describe("queued input", () => {
  it("queues the draft on alt+enter without steering or starting a turn", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.terminal.type("later please");
    harness.terminal.feed("\x1b\r");
    await flush();
    app.renderNow();

    assert.deepEqual(backend.steers, [], "alt+enter never steers");
    assert.deepEqual(backend.turns, [], "alt+enter never starts a turn");

    const text = screenText(app);
    assert.match(text, /1 条待发/);
    assert.match(text, /later please/);
    assert.equal(text.split("later please").length - 1, 1, "the text moved from the Editor into the preview");

    // The Editor is empty: a bare Enter must not submit the queued text.
    harness.terminal.pressEnter();
    await flush();
    assert.deepEqual(backend.steers, []);

    await quit(harness);
  });

  it("offers click-to-cancel-first and click-to-clear in the pending preview", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.terminal.type("first message");
    harness.terminal.feed("\x1b\r");
    harness.terminal.type("second message");
    harness.terminal.feed("\x1b\r");
    await flush();
    app.renderNow();
    assert.match(screenText(app), /2 条待发/);

    const cancel = locate(app, "[取消首条]");
    clickAt(harness, cancel.column, cancel.row);
    await flush();
    app.renderNow();

    assert.match(screenText(app), /1 条待发/);
    assert.match(screenText(app), /second message/);
    assert.doesNotMatch(screenText(app), /first message/);

    const clear = locate(app, "[清空]");
    clickAt(harness, clear.column, clear.row);
    await flush();
    app.renderNow();

    assert.doesNotMatch(screenText(app), /条待发/);
    assert.doesNotMatch(screenText(app), /second message/);

    await quit(harness);
  });
});

describe("turn completion and the queue", () => {
  async function queue(harness: Harness, text: string): Promise<void> {
    harness.terminal.type(text);
    harness.terminal.feed("\x1b\r");
    await flush();
  }

  it("auto-sends exactly one queued item when a turn completes successfully", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    await queue(harness, "queued one");
    await queue(harness, "queued two");

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "completed" });
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 1, "only the head of the queue auto-sends");
    assert.equal(backend.turns[0]!.text, "queued one");
    assert.match(screenText(app), /1 条待发：queued two/);

    // The next completed turn drains the next item, one per turn.
    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "completed" });
    await flush();
    await flush();
    app.renderNow();
    assert.equal(backend.turns.length, 2);
    assert.equal(backend.turns[1]!.text, "queued two");
    assert.doesNotMatch(screenText(app), /条待发/);

    await quit(harness);
  });

  it("pauses the queue after an interrupted turn and only sends on an explicit click", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    await queue(harness, "after interrupt");

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "interrupted" });
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 0, "an interrupted turn never auto-fires the queue");
    assert.match(screenText(app), /队列已暂停/);
    assert.match(screenText(app), /\[发送\]/);
    assert.match(screenText(app), /\[清空\]/);
    assert.match(screenText(app), /after interrupt/);

    const send = locate(app, "[发送]");
    clickAt(harness, send.column, send.row);
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 1, "the explicit send runs the head");
    assert.equal(backend.turns[0]!.text, "after interrupt");
    assert.doesNotMatch(screenText(app), /队列已暂停/, "a successful manual send resumes the queue");

    await quit(harness);
  });

  it("pauses the queue after a failed turn and never auto-fires it", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    await queue(harness, "after failure");

    backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      status: "failed",
      errorMessage: "unexpected status 500",
    });
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 0, "a failed turn never auto-fires the queue");
    assert.match(screenText(app), /队列已暂停（上次 Turn 失败）/);
    assert.match(screenText(app), /after failure/);
    assert.match(screenText(app), /Turn 失败/);
    assert.match(screenText(app), /\[发送\]/);
    assert.match(screenText(app), /\[清空\]/);

    await quit(harness);
  });

  it("keeps a queued item and pauses the queue when its turn/start fails", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    await queue(harness, "survives a failure");
    backend.startTurnError = new Error("cannot start a turn");

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "completed" });
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 1, "the queued item was attempted once");
    assert.match(screenText(app), /队列已暂停/);
    assert.match(screenText(app), /survives a failure/, "the item is back in the preview, not lost");
    assert.match(screenText(app), /发送失败/);

    await quit(harness);
  });
});
