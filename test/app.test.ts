import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly order: string[];
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function makeApp(
  overrides: Partial<CreateAppOptions> = {},
  harness: { columns?: number; rows?: number; order?: string[] } = {},
): Promise<Harness> {
  const clock = new FakeClock();
  const order = harness.order ?? [];
  const terminal = new MockTerminal(harness.columns ?? 80, harness.rows ?? 24, { order });
  const backend = new FakeBackend({ order });
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/15-skeleton",
    packageVersion: "0.0.1",
    clock,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, order, exit };
}

/** Rendered text of the last frame, ANSI stripped, one string per row. */
const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");
const visibleChars = (app: App): number => screenText(app).replace(/\s+/g, "").length;

async function slashCommand(harness: Harness, command: string): Promise<void> {
  harness.terminal.type(command);
  harness.terminal.pressEnter();
  await flush();
}

async function quit(harness: Harness): Promise<AppExit> {
  await slashCommand(harness, "/quit");
  return harness.exit;
}

const SPINNERS = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

describe("app startup", () => {
  it("enters the alt screen with mouse tracking and renders the footer", async () => {
    const harness = await makeApp({}, { columns: 100, rows: 30 });
    const writes = harness.terminal.all();

    assert.match(writes, /\x1b\[\?1049h/, "the alternate screen is entered");
    assert.match(writes, /\x1b\[\?1000h/, "mouse tracking is on");
    assert.equal(harness.terminal.started, true);

    const text = screenText(harness.app);
    assert.match(text, /gpt-6\.3-astra/);
    assert.match(text, /medium/);
    assert.match(text, /on-request\/read-only/);
    assert.match(text, /codex-tui-work/);
    assert.match(text, /Thread 01a2c761/);
    assert.ok(
      harness.app.screenLines().some((row) => stripTerminalSequences(row).trimEnd().endsWith("┃")),
      "the timeline reserves its scrollbar column even when there is nothing to scroll",
    );

    await quit(harness);
  });

  it("shows the startup warning once and keeps running", async () => {
    const warning = "当前 codex 为 0.181.0，适配目标为 0.180.x";
    const harness = await makeApp({ startupNotices: [{ level: "warning", text: warning }] });
    harness.app.renderNow();

    assert.match(screenText(harness.app), new RegExp(warning.replaceAll(".", "\\.")));

    const exitBefore = harness.terminal.writes.length;
    await quit(harness);
    assert.equal((await harness.exit).code, 0);
    const tail = harness.terminal.writes.slice(exitBefore).join("");
    assert.equal(tail.split(warning).length - 1, 0, "the notice is not re-shown after the flash expires");
  });

  it("sets the terminal title to the working directory", async () => {
    const harness = await makeApp();
    assert.match(harness.terminal.title, /codex-tui/);

    await quit(harness);
  });
});

describe("app input", () => {
  it("submits typed text to the backend when Enter arrives as its own event", async () => {
    const harness = await makeApp();

    harness.terminal.feed("hello there");
    harness.terminal.pressEnter();

    assert.deepEqual(harness.backend.turns, [{ text: "hello there" }]);

    await quit(harness);
  });

  it("ignores an empty submit", async () => {
    const harness = await makeApp();

    harness.terminal.pressEnter();
    harness.terminal.feed("   ");
    harness.terminal.pressEnter();

    assert.deepEqual(harness.backend.turns, []);
    await quit(harness);
  });

  it("reports an unknown slash command without starting a turn", async () => {
    const harness = await makeApp();

    await slashCommand(harness, "/nope");
    assert.deepEqual(harness.backend.turns, []);
    assert.match(screenText(harness.app), /未知命令/);
    // §5.2 keeps the unknown command in the Editor, so clear the line before typing /quit.
    harness.terminal.feed("\x1b");
    harness.app.renderNow();

    await quit(harness);
  });

  it("turns a failed turn/start into a timeline notice instead of crashing", async () => {
    const backend = new FakeBackend();
    backend.startTurnError = new Error("no active thread");
    const clock = new FakeClock();
    const terminal = new MockTerminal(80, 24);
    const app = createApp({
      terminal,
      backend,
      threadInfo: THREAD,
      cwd: CWD,
      homeDir: "/Users/tester",
      gitBranch: null,
      packageVersion: "0.0.1",
      clock,
    });
    const exit = app.start();
    app.renderNow();

    terminal.feed("hi");
    terminal.pressEnter();
    await flush();
    app.renderNow();

    assert.match(screenText(app), /发送失败/);
    assert.match(screenText(app), /hi/, "the failed draft is restored instead of dropped");

    terminal.feed("\x15"); // Editor ctrl+u clears the restored draft before typing /quit
    terminal.type("/quit");
    terminal.pressEnter();
    assert.equal((await exit).code, 0);
  });
});

describe("app streaming", () => {
  it("grows the visible frame for every agent delta and ends with the full text", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;
    const threadId = THREAD.threadId;

    harness.terminal.feed("say hi");
    harness.terminal.pressEnter();
    await flush();

    backend.emit({ type: "turn-started", threadId, turnId: "turn-1" });
    backend.emit({ type: "item-started", threadId, turnId: "turn-1", item: { kind: "user-message", id: "u1", text: "say hi" } });
    backend.emit({ type: "item-completed", threadId, turnId: "turn-1", item: { kind: "user-message", id: "u1", text: "say hi" } });
    backend.emit({ type: "item-started", threadId, turnId: "turn-1", item: { kind: "agent-message", id: "a1", text: "" } });
    app.renderNow();

    const deltas = ["Hello", " from", " the", " fake", " backend."];
    let previous = visibleChars(app);
    const clearsBefore = (harness.terminal.all().match(/\x1b\[2J/g) ?? []).length;
    for (const delta of deltas) {
      backend.emit({ type: "agent-message-delta", threadId, turnId: "turn-1", itemId: "a1", delta });
      app.renderNow();
      const current = visibleChars(app);
      assert.ok(current > previous, `frame grew after delta "${delta}" (${previous} -> ${current})`);
      previous = current;
    }

    backend.emit({
      type: "item-completed",
      threadId,
      turnId: "turn-1",
      item: { kind: "agent-message", id: "a1", text: "Hello from the fake backend." },
    });
    backend.emit({ type: "turn-completed", threadId, turnId: "turn-1", status: "completed" });
    app.renderNow();

    assert.match(screenText(app).replace(/\s+/g, " "), /Hello from the fake backend\./);
    assert.equal(
      (harness.terminal.all().match(/\x1b\[2J/g) ?? []).length,
      clearsBefore,
      "streaming never forces a full-screen redraw",
    );

    await quit(harness);
  });

  it("does not duplicate the user message when item/completed follows item/started", async () => {
    const harness = await makeApp();
    const threadId = THREAD.threadId;

    for (const type of ["item-started", "item-completed"] as const) {
      harness.backend.emit({ type, threadId, turnId: "turn-1", item: { kind: "user-message", id: "u1", text: "only once" } });
    }
    harness.app.renderNow();

    const occurrences = screenText(harness.app).split("only once").length - 1;
    assert.equal(occurrences, 1);

    await quit(harness);
  });

  it("marks an interrupted turn with a dim line instead of a failure card", async () => {
    const harness = await makeApp();

    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "interrupted" });
    harness.app.renderNow();

    assert.match(screenText(harness.app), /Turn 已中断/);
    await quit(harness);
  });

  it("renders a failed turn with its server error message", async () => {
    const harness = await makeApp();

    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      status: "failed",
      errorMessage: "unexpected status 401 Unauthorized",
    });
    harness.app.renderNow();

    assert.match(screenText(harness.app), /Turn 失败/);
    assert.match(screenText(harness.app), /401 Unauthorized/);
    await quit(harness);
  });

  it("shows retry hints transiently and warnings inline", async () => {
    const harness = await makeApp();

    harness.backend.emit({ type: "error", message: "Reconnecting... 2/5", willRetry: true });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /Reconnecting\.\.\. 2\/5/);

    harness.backend.emit({ type: "warning", message: "Falling back from WebSockets to HTTPS transport." });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /Falling back from WebSockets/);

    await quit(harness);
  });
});

describe("app exit", () => {
  it("exits 0 on /quit and restores the terminal before shutting the backend down", async () => {
    const harness = await makeApp();
    const exit = await quit(harness);

    assert.equal(exit.code, 0);
    const writes = harness.terminal.all();
    assert.match(writes, /\x1b\[\?1049l/, "the alternate screen is left");
    assert.match(writes, /\x1b\[\?1006l/, "mouse tracking is disabled");
    assert.match(writes, /\x1b\[\?25h/, "the cursor is shown again");
    assert.equal(harness.terminal.started, false);

    assert.equal(harness.backend.shutdownCalls, 1);
    assert.equal(harness.backend.listenerCount, 0, "the event subscription is released");
    assert.ok(
      harness.order.indexOf("terminal.stop") < harness.order.indexOf("backend.shutdown"),
      `terminal restore precedes backend termination (${harness.order.join(", ")})`,
    );
    assert.equal(harness.clock.pendingTimers, 0, "no timers survive shutdown");
  });

  it("treats /exit as an alias of /quit", async () => {
    const harness = await makeApp();

    await slashCommand(harness, "/exit");
    assert.equal((await harness.exit).code, 0);
    assert.equal(harness.backend.shutdownCalls, 1);
  });

  it("exits 0 on a second Ctrl+C within two seconds while idle", async () => {
    const harness = await makeApp();

    harness.terminal.feed("\x03");
    harness.clock.advance(1_500);
    await flush();
    assert.equal(harness.backend.shutdownCalls, 0, "one press only arms the exit");

    harness.terminal.feed("\x03");
    const exit = await harness.exit;

    assert.equal(exit.code, 0);
    assert.equal(harness.terminal.started, false);
  });

  it("does not exit when the second Ctrl+C arrives after the window", async () => {
    const harness = await makeApp();

    harness.terminal.feed("\x03");
    harness.clock.advance(2_100);
    harness.terminal.feed("\x03");
    await flush();

    assert.equal(harness.backend.shutdownCalls, 0, "a slow double press is not an exit");
    assert.equal(harness.terminal.started, true);

    await quit(harness);
  });

  it("interrupts a running turn on Ctrl+C and never exits while it runs", async () => {
    const harness = await makeApp();

    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.app.renderNow();

    harness.terminal.feed("\x03");
    await flush();
    assert.deepEqual(harness.backend.interrupted, ["turn-7"]);
    assert.equal(harness.terminal.started, true);

    harness.clock.advance(500);
    harness.terminal.feed("\x03");
    await flush();
    assert.deepEqual(harness.backend.interrupted, ["turn-7"], "the 1.5s debounce swallows the repeat");
    assert.equal(harness.backend.shutdownCalls, 0, "Ctrl+C during a Turn never quits");
    assert.equal(harness.terminal.started, true);

    await quit(harness);
  });

  it("clears the spinner and exits when the backend dies mid-turn", async () => {
    const harness = await makeApp();

    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    harness.clock.advance(150);
    harness.app.renderNow();
    assert.match(screenText(harness.app), SPINNERS, "a spinner is showing while the turn runs");

    harness.backend.emit({ type: "backend-exited", expected: false, code: 1, signal: null });
    const exit = await harness.exit;

    assert.equal(exit.code, 0);
    assert.equal(harness.clock.pendingTimers, 0, "no spinner timer is left running");

    const finalDocument = harness.terminal.writes.at(-1) ?? "";
    const finalText = stripTerminalSequences(finalDocument);
    assert.match(finalText, /后端连接已断开/, "the timeline explains what happened");
    assert.equal(SPINNERS.test(finalText), false, "the reprinted document has no spinning glyph");
    assert.match(finalText, /空闲/, "the footer is back to idle");
  });
});

describe("app layout width safety", () => {
  it("keeps every rendered row within the terminal width at several sizes", async () => {
    const harness = await makeApp();
    const threadId = THREAD.threadId;

    harness.terminal.feed("中文测试 a long message that will wrap at narrow widths");
    harness.terminal.pressEnter();
    await flush();
    harness.backend.emit({ type: "turn-started", threadId, turnId: "turn-1" });
    harness.backend.emit({ type: "item-started", threadId, turnId: "turn-1", item: { kind: "user-message", id: "u1", text: "中文测试 a long message that will wrap at narrow widths" } });
    harness.backend.emit({ type: "item-started", threadId, turnId: "turn-1", item: { kind: "agent-message", id: "a1", text: "" } });

    for (const columns of [120, 80, 60, 40]) {
      harness.terminal.resize(columns, 20);
      harness.app.renderNow();
      harness.backend.emit({
        type: "agent-message-delta",
        threadId,
        turnId: "turn-1",
        itemId: "a1",
        delta: "回复内容 wrapped across many columns and lines.",
      });
      harness.app.renderNow();

      const rows = harness.app.screenLines();
      for (const row of rows) {
        assert.ok(visibleWidth(row) <= columns, `row width ${visibleWidth(row)} <= ${columns}`);
      }
    }

    await quit(harness);
  });
});

describe("card header [复制] action (A2)", () => {
  it("copies the card's raw plain text with a toast and does not open the reader or pin", async () => {
    const osc52: string[] = [];
    const harness = await makeApp({
      clipboardWriter: { nativeClipboard: undefined, osc52: (sequence: string) => osc52.push(sequence) },
    });
    const turnId = "turn-copy";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId,
      item: {
        kind: "command",
        id: "copy-cmd",
        command: "printf hi",
        cwd: CWD,
        status: "completed",
        aggregatedOutput: "hi\n",
        exitCode: 0,
        durationMs: 4,
      } as never,
    });
    harness.backend.emit({
      type: "item-completed",
      threadId: THREAD.threadId,
      turnId,
      item: {
        kind: "command",
        id: "copy-cmd",
        command: "printf hi",
        cwd: CWD,
        status: "completed",
        aggregatedOutput: "hi\n",
        exitCode: 0,
        durationMs: 4,
      } as never,
    });
    harness.app.renderNow();

    const rows = screenRows(harness.app);
    const row = rows.findIndex((line) => line.includes("$ printf hi"));
    assert.ok(row >= 0, "the command card header is on screen");
    const index = rows[row]!.indexOf("复制");
    assert.ok(index >= 0, "the header shows [复制] next to [全文]");
    const column = visibleWidth(rows[row]!.slice(0, index));

    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(row + 1)}M`);
    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(row + 1)}m`);
    await flush();
    harness.app.renderNow();

    assert.match(screenText(harness.app), /已复制卡片内容/, "the copy toast is shown");
    assert.equal(osc52.length > 0, true, "the text reached the clipboard bridge");
    assert.doesNotMatch(screenText(harness.app), /全文 · \$ printf hi/, "copying is not the full-view action");
    // The flash line covers the card header while it lives, so "the pin was not written" is
    // asserted on the card object itself in test/base-card.test.ts.

    await quit(harness);
  });
});
