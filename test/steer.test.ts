import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { BackendRequestError } from "../src/backend/backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
    gitBranch: "ticket/16-steer",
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

async function submit(harness: Harness, text: string): Promise<void> {
  harness.terminal.type(text);
  harness.terminal.pressEnter();
  await flush();
  await flush();
}

async function quit(harness: Harness): Promise<AppExit> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  return harness.exit;
}

/** Feeds a left click (press + release) at a 0-based screen column/row. */
function clickAt(harness: Harness, column: number, row: number): void {
  const x = column + 1;
  const y = row + 1;
  harness.terminal.feed(`\x1b[<0;${x};${y}M`);
  harness.terminal.feed(`\x1b[<0;${x};${y}m`);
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

describe("steer: running turn", () => {
  it("sends the exact turn/steer params, shows an optimistic 插话 card, and reconciles by clientId", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    app.renderNow();

    harness.terminal.type("focus on the failing test");
    harness.terminal.pressEnter();
    app.renderNow();

    assert.equal(backend.steers.length, 1, "Enter during a running turn steers instead of starting");
    const steer = backend.steers[0]!;
    assert.equal(steer.threadId, THREAD.threadId);
    assert.equal(steer.expectedTurnId, "turn-7");
    assert.match(steer.clientUserMessageId, UUID_V4, "clientUserMessageId is a UUID v4");
    assert.deepEqual(steer.input, [{ type: "text", text: "focus on the failing test", text_elements: [] }]);
    assert.deepEqual(backend.turns, [], "no new turn is started");

    assert.match(screenText(app), /插话/);
    assert.match(screenText(app), /发送中/);
    assert.equal(screenText(app).split("focus on the failing test").length - 1, 1, "the optimistic card appears once");

    await flush();
    await flush();
    app.renderNow();
    assert.doesNotMatch(screenText(app), /发送中/, "the turn/steer receipt clears the sending marker");

    // The server acknowledges with the real userMessage item carrying the same clientId.
    backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      item: { kind: "user-message", id: "item-u1", text: "focus on the failing test", clientId: steer.clientUserMessageId },
    });
    backend.emit({
      type: "item-completed",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      item: { kind: "user-message", id: "item-u1", text: "focus on the failing test", clientId: steer.clientUserMessageId },
    });
    app.renderNow();

    const text = screenText(app);
    assert.equal(text.split("focus on the failing test").length - 1, 1, "server echo merges into the optimistic card");
    assert.doesNotMatch(text, /发送中/, "the sending marker disappears once confirmed");

    // A repeat notification for the same item id must not add a second card.
    backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      item: { kind: "user-message", id: "item-u1", text: "focus on the failing test", clientId: steer.clientUserMessageId },
    });
    app.renderNow();
    assert.equal(screenText(app).split("focus on the failing test").length - 1, 1);

    await quit(harness);
  });

  it("retries once with the latest active turn id when expectedTurnId is stale", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-6" });

    let rejectFirst: (error: unknown) => void = () => {};
    let calls = 0;
    backend.steerHandler = (input) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<{ turnId: string }>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve({ turnId: input.expectedTurnId });
    };

    harness.terminal.type("retry me");
    harness.terminal.pressEnter();
    const clientId = backend.steers[0]!.clientUserMessageId;
    assert.equal(backend.steers[0]!.expectedTurnId, "turn-6");

    // The server's active turn moved on while our steer was in flight.
    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-9" });
    rejectFirst(new BackendRequestError(-32600, "expected active turn id `turn-6` but found `turn-9`"));
    await flush();
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.steers.length, 2, "exactly one retry");
    assert.equal(backend.steers[1]!.expectedTurnId, "turn-9", "the retry uses the latest tracked id");
    assert.equal(backend.steers[1]!.clientUserMessageId, clientId, "the retry keeps the same client message id");
    assert.equal(screenText(app).split("retry me").length - 1, 1, "the optimistic card is reused, never duplicated");
    assert.doesNotMatch(screenText(app), /发送中/);

    await quit(harness);
  });

  it("keeps the draft in the Editor when a steer fails without a recoverable reason", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.steerError = new BackendRequestError(-32603, "internal explosion");

    harness.terminal.type("do not lose me");
    harness.terminal.pressEnter();
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.steers.length, 1);
    assert.deepEqual(backend.turns, [], "a failed steer never silently starts a new turn");
    assert.match(screenText(app), /插话失败/);
    assert.doesNotMatch(screenText(app), /你\s+插话/, "the unconfirmed optimistic card is removed");
    assert.match(screenText(app), /do not lose me/, "the draft is restored into the Editor");

    // Prove it is really back in the Editor: Enter submits it again.
    harness.terminal.pressEnter();
    await flush();
    assert.equal(backend.steers.length, 2);
    assert.equal(backend.steers[1]!.input[0]?.type === "text", true);

    // Clear the restored draft (Editor ctrl+u) so /quit reaches the command parser.
    harness.terminal.feed("\x15");
    await quit(harness);
  });

  it("falls back to turn/start when the active turn ended while the steer was in flight", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });

    let rejectSteer: (error: unknown) => void = () => {};
    backend.steerHandler = () =>
      new Promise<{ turnId: string }>((_resolve, reject) => {
        rejectSteer = reject;
      });

    harness.terminal.type("fallback text");
    harness.terminal.pressEnter();
    const clientId = backend.steers[0]!.clientUserMessageId;

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "completed" });
    rejectSteer(new BackendRequestError(-32600, "no active turn to steer"));
    await flush();
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.steers.length, 1);
    assert.equal(backend.turns.length, 1, "the steer is re-offered as a normal turn");
    assert.equal(backend.turns[0]!.text, "fallback text");
    assert.equal(backend.turns[0]!.clientUserMessageId, clientId, "the same client id keeps reconciliation possible");
    assert.equal(screenText(app).split("fallback text").length - 1, 1, "exactly one card is kept");
    assert.doesNotMatch(screenText(app), /发送中/);
    assert.doesNotMatch(screenText(app), /插话失败/);

    await quit(harness);
  });
});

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

  it("moves an un-steerable draft into the queue with a toast instead of failing", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.steerError = new BackendRequestError(-32600, "active turn is not steerable");

    harness.terminal.type("queue this instead");
    harness.terminal.pressEnter();
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.steers.length, 1);
    assert.deepEqual(backend.turns, [], "a non-steerable turn does not start a second turn");
    assert.match(screenText(app), /本轮不可插话/);
    assert.match(screenText(app), /1 条待发/);
    assert.equal(screenText(app).split("queue this instead").length - 1, 1, "the draft is not duplicated or lost");
    assert.doesNotMatch(screenText(app), /你\s+插话/, "the rejected optimistic card is removed");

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

  it("queues a steer that races a mid-transition start instead of starting a second turn", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    await queue(harness, "queued first");

    let rejectSteer: (error: unknown) => void = () => {};
    backend.steerHandler = () =>
      new Promise<{ turnId: string }>((_resolve, reject) => {
        rejectSteer = reject;
      });
    let resolveStart: (value: { turnId: string }) => void = () => {};
    backend.startTurnHandler = () =>
      new Promise<{ turnId: string }>((resolve) => {
        resolveStart = resolve;
      });

    harness.terminal.type("late steer");
    harness.terminal.pressEnter();

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "completed" });
    await flush();
    assert.equal(backend.turns.length, 1, "the queue head started and is in flight");
    assert.equal(backend.turns[0]!.text, "queued first");

    rejectSteer(new BackendRequestError(-32600, "no active turn to steer"));
    await flush();
    await flush();
    app.renderNow();

    assert.equal(backend.turns.length, 1, "no second turn/start is issued mid-transition");
    assert.match(screenText(app), /1 条待发：late steer/, "the steer text is queued, not lost");
    assert.doesNotMatch(screenText(app), /你\s+插话/, "the optimistic steer card is withdrawn");

    resolveStart({ turnId: "turn-8" });
    await flush();
    await quit(harness);
  });
});

describe("interrupt routing", () => {
  it("clears the Editor on Esc with text and interrupts only on the next empty Esc", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.terminal.type("draft to clear");
    harness.terminal.feed("\x1b");
    await flush();
    app.renderNow();

    assert.deepEqual(backend.interrupted, [], "Esc with text never interrupts");
    assert.doesNotMatch(screenText(app), /draft to clear/, "the Editor was cleared");

    harness.terminal.feed("\x1b");
    await flush();
    assert.deepEqual(backend.interrupted, ["turn-7"], "the next empty Esc interrupts");

    await quit(harness);
  });

  it("treats a whitespace-only draft as text: Esc clears it and never interrupts", async () => {
    const harness = await makeApp();
    const { app, backend, terminal } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    terminal.type("   ");
    terminal.feed("\x1b");
    await flush();
    app.renderNow();

    assert.deepEqual(backend.interrupted, [], "a space-only draft is still a draft (spec §3.2 layer 5)");
    assert.equal(backend.turns.length, 0);

    // The first Esc consumed the key by clearing the raw draft; the next one reaches layer 6.
    terminal.feed("\x1b");
    await flush();
    assert.deepEqual(backend.interrupted, ["turn-7"], "the next truly empty Esc interrupts");

    await quit(harness);
  });

  it("debounces rapid Esc/Ctrl+C presses into a single turn/interrupt", async () => {
    const harness = await makeApp();
    const { app, backend, clock } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });

    harness.terminal.feed("\x1b");
    harness.terminal.feed("\x03");
    harness.terminal.feed("\x1b");
    await flush();
    assert.deepEqual(backend.interrupted, ["turn-7"], "one interrupt per 1.5s window");

    clock.advance(1_501);
    harness.terminal.feed("\x1b");
    await flush();
    assert.deepEqual(backend.interrupted, ["turn-7", "turn-7"], "after the window a new interrupt is allowed");
    app.renderNow();

    // Ctrl+C during a running turn must never quit, no matter how often it is pressed.
    assert.equal(backend.shutdownCalls, 0);
    assert.equal(harness.terminal.started, true);

    await quit(harness);
  });

  it("silently ignores -32600 no active turn to interrupt", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.interruptError = new BackendRequestError(-32600, "no active turn to interrupt");

    harness.terminal.feed("\x1b");
    await flush();
    await flush();
    app.renderNow();

    assert.doesNotMatch(screenText(app), /中断失败/);
    assert.doesNotMatch(screenText(app), /no active turn/);
    assert.equal(backend.shutdownCalls, 0);

    await quit(harness);
  });
});

const SPINNERS = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

describe("turn terminal states and notices", () => {
  it("shows one transient retry line for willRetry errors and clears it on recovery", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.emit({ type: "error", message: "Reconnecting... 2/5", willRetry: true });
    app.renderNow();

    const during = screenText(app);
    assert.equal(during.split("Reconnecting... 2/5").length - 1, 1, "exactly one retry line");
    assert.doesNotMatch(during, /✗/, "a retry is never presented as a failure card");

    backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId: "turn-7", item: { kind: "agent-message", id: "a1", text: "" } });
    backend.emit({ type: "agent-message-delta", threadId: THREAD.threadId, turnId: "turn-7", itemId: "a1", delta: "back online" });
    app.renderNow();

    assert.doesNotMatch(screenText(app), /Reconnecting\.\.\. 2\/5/, "the retry line disappears once streaming recovers");

    await quit(harness);
  });

  it("writes a warning as one amber timeline line without a modal", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "warning", message: "Falling back from WebSockets to HTTPS transport." });
    app.renderNow();

    assert.equal(screenText(app).split("Falling back from WebSockets").length - 1, 1);

    await quit(harness);
  });

  it("renders a dim separator when thread/compacted arrives", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "thread-compacted", threadId: THREAD.threadId, turnId: "turn-7" });
    app.renderNow();

    assert.match(screenText(app), /上下文已压缩（compacted）/);

    await quit(harness);
  });

  it("renders an expandable failed-turn card with a retry affordance", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      status: "failed",
      errorMessage: "unexpected status 401 Unauthorized",
      errorDetails: {
        codexErrorInfo: '{"httpConnectionFailed":{"httpStatusCode":401}}',
        additionalDetails: "request id: req_123",
      },
    });
    app.renderNow();

    const collapsed = screenText(app);
    assert.match(collapsed, /Turn 失败/);
    assert.match(collapsed, /401 Unauthorized/);
    assert.match(collapsed, /\[重试\]/);
    assert.match(collapsed, /\[详情\]/);
    assert.doesNotMatch(collapsed, /req_123/, "diagnostics stay collapsed by default");

    const messageRow = locate(app, "401 Unauthorized");
    clickAt(harness, messageRow.column, messageRow.row);
    await flush();
    app.renderNow();
    assert.match(screenText(app), /req_123/, "clicking the card expands its diagnostics");
    assert.match(screenText(app), /httpConnectionFailed/, "codexErrorInfo is shown expanded");
    assert.match(screenText(app), /\[收起\]/);

    const retry = locate(app, "[重试]");
    clickAt(harness, retry.column, retry.row);
    await flush();
    app.renderNow();
    assert.match(
      screenText(app),
      /该失败 Turn 没有可重试的输入/,
      "retry without a replayable user message explains why instead of sending an empty turn",
    );

    await quit(harness);
  });

  it("marks in-progress cards interrupted and stops every spinner", async () => {
    const harness = await makeApp();
    const { app, backend, clock } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      item: { kind: "agent-message", id: "a1", text: "" },
    });
    backend.emit({ type: "agent-message-delta", threadId: THREAD.threadId, turnId: "turn-7", itemId: "a1", delta: "partial answer" });
    clock.advance(150);
    app.renderNow();
    assert.match(screenText(app), SPINNERS, "a spinner is showing while streaming");

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "interrupted" });
    app.renderNow();

    const text = screenText(app);
    assert.match(text, /partial answer/);
    assert.match(text, /（已中断）/, "the unfinished card is frozen as interrupted");
    assert.match(text, /— Turn 已中断 —/);
    assert.equal(SPINNERS.test(text), false, "no spinner survives the interrupt");
    assert.match(text, /空闲/);

    await quit(harness);
  });

  it("clears the spinner on a completed turn", async () => {
    const harness = await makeApp();
    const { app, backend, clock } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    clock.advance(150);
    app.renderNow();
    assert.match(screenText(app), SPINNERS);

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-7", status: "completed" });
    app.renderNow();

    assert.equal(SPINNERS.test(screenText(app)), false);
    assert.match(screenText(app), /空闲/);

    await quit(harness);
  });
});
