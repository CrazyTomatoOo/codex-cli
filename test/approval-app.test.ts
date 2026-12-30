import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import type { BackendEvent } from "../src/backend/backend.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * App-level acceptance for ticket #20 (`interaction-approvals-steer.md` §1/§3/§5):
 * serial FIFO focus advance, key isolation from the Editor, selection-copy precedence,
 * `serverRequest/resolved` idempotence, turn sweeps and the non-current-thread refusal.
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

async function makeApp(overrides: Partial<CreateAppOptions> = {}, size: { columns?: number; rows?: number } = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(size.columns ?? 110, size.rows ?? 32);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/20-approvals",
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

function approval(
  requestId: number,
  overrides: Partial<Extract<BackendEvent, { type: "approval-request" }>> = {},
): Extract<BackendEvent, { type: "approval-request" }> {
  return {
    type: "approval-request",
    method: "item/commandExecution/requestApproval",
    requestId,
    kind: "command",
    threadId: THREAD.threadId,
    turnId: "turn-1",
    itemId: `item-${String(requestId)}`,
    params: { kind: "command", command: `echo request-${String(requestId)}`, availableDecisions: null },
    ...overrides,
  };
}

const answers = (harness: Harness): { requestId: number | string; result: unknown }[] =>
  harness.backend.serverRequestAnswers;

describe("app approval queue", () => {
  it("shows one dialog at a time for three concurrent approvals and advances FIFO with focus", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(approval(1));
    backend.emit(approval(2));
    backend.emit(approval(3));
    app.renderNow();

    let text = screenText(app);
    assert.match(text, /echo request-1/);
    assert.doesNotMatch(text, /echo request-2/);
    assert.doesNotMatch(text, /echo request-3/);
    assert.match(text, /待处理 3/);

    terminal.type("y");
    app.renderNow();
    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "accept" } }]);
    text = screenText(app);
    assert.doesNotMatch(text, /echo request-1/);
    assert.match(text, /echo request-2/);
    assert.match(text, /待处理 2/);

    // The second dialog now owns the keyboard: "s" answers it, not the Editor.
    terminal.type("s");
    app.renderNow();
    assert.deepEqual(answers(harness)[1], { requestId: 2, result: { decision: "acceptForSession" } });
    text = screenText(app);
    assert.match(text, /echo request-3/);
    assert.doesNotMatch(text, /待处理/);

    terminal.type("n");
    app.renderNow();
    assert.deepEqual(answers(harness)[2], { requestId: 3, result: { decision: "decline" } });
    assert.doesNotMatch(screenText(app), /echo request-/);
  });

  it("never leaks dialog letters into the Editor and returns focus to it afterwards", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit(approval(1));
    app.renderNow();

    terminal.type("zqxj");
    app.renderNow();
    assert.doesNotMatch(screenText(app), /zqxj/);

    // Esc is the dialog's minimum negative, not an Editor clear (the Editor is empty anyway).
    terminal.feed("\x1b");
    app.renderNow();
    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "decline" } }]);

    // If a letter had leaked, Enter would now start a Turn with that draft.
    terminal.pressEnter();
    await flush();
    assert.equal(backend.turns.length, 0, "no dialog keystroke reached the Editor");

    terminal.type("hello editor");
    app.renderNow();
    assert.match(screenText(app), /hello editor/, "focus returned to the Editor after the last dialog");
  });

  it("routes Ctrl+C inside a dialog to its Esc minimum-negative instead of interrupting or exiting", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    backend.emit(approval(1));
    app.renderNow();

    terminal.feed("\x03");
    app.renderNow();

    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "decline" } }]);
    assert.deepEqual(backend.interrupted, [], "Ctrl+C did not interrupt while a modal was open");
    assert.equal(backend.shutdownCalls, 0);
  });

  it("settles on serverRequest/resolved, tolerates duplicate and late deliveries, and advances", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit(approval(1));
    backend.emit(approval(2));
    app.renderNow();

    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 1 });
    app.renderNow();
    assert.match(screenText(app), /echo request-2/);
    assert.doesNotMatch(screenText(app), /待处理/);

    // Duplicate and late deliveries are no-ops and must not crash or write replies.
    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 1 });
    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 999 });
    app.renderNow();
    assert.match(screenText(app), /echo request-2/);
    assert.deepEqual(answers(harness), []);
  });

  it("sweeps a completed turn's pending approvals and leaves other turns", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit(approval(1, { turnId: "turn-1" }));
    backend.emit(approval(2, { turnId: "turn-2" }));
    app.renderNow();

    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "interrupted" });
    app.renderNow();

    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "decline" } }]);
    assert.match(screenText(app), /echo request-2/);
  });

  it("refuses an approval from a non-current thread without a modal and logs it", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit(approval(7, { threadId: "01ffffffff-0000-4000-8000-000000000000" }));
    app.renderNow();

    assert.doesNotMatch(screenText(app), /echo request-7/);
    assert.deepEqual(answers(harness), [{ requestId: 7, result: { decision: "decline" } }]);
    assert.match(backend.logs.join("\n"), /01ffffffff-0000-4000-8000-000000000000/);
  });

  it("masks a dialog that arrives after turn/interrupt and disables it until it settles", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    app.renderNow();
    terminal.feed("\x03");
    await flush();
    assert.deepEqual(backend.interrupted, ["turn-1"]);

    backend.emit(approval(1));
    app.renderNow();
    assert.match(screenText(app), /正在中断/);

    terminal.type("y");
    app.renderNow();
    assert.deepEqual(answers(harness), [], "buttons are disabled while interrupting");

    // `turn/completed` is the fallback sweep when `serverRequest/resolved` never arrives.
    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "interrupted" });
    app.renderNow();
    assert.doesNotMatch(screenText(app), /echo request-1/);
    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "decline" } }]);

    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 1 });
    app.renderNow();

    backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 1 });
    app.renderNow();
    assert.doesNotMatch(screenText(app), /⟳ 正在中断/);
    assert.deepEqual(answers(harness), [{ requestId: 1, result: { decision: "decline" } }]);
  });

  it("keeps streaming the timeline while a dialog is open", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    backend.emit(approval(1));
    backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      item: {
        kind: "command",
        id: "cmd-1",
        command: "echo background",
        cwd: CWD,
        status: "inProgress",
        aggregatedOutput: "",
        exitCode: null,
        durationMs: null,
        raw: { type: "commandExecution", id: "cmd-1", command: "echo background" },
      },
    });
    backend.emit({
      type: "command-output-delta",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      itemId: "cmd-1",
      delta: "background output\n",
    });
    app.renderNow();

    harness.terminal.feed("\x1b");
    app.renderNow();
    assert.match(screenText(app), /background output/);
  });

  it("uses the item's captured file changes in the file-change dialog", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      item: {
        kind: "file-change",
        id: "item-2",
        changes: [{ path: "src/approved.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-old\n+new\n" }],
        status: "inProgress",
        raw: {},
      },
    });
    backend.emit(
      approval(2, { kind: "file-change", method: "item/fileChange/requestApproval", itemId: "item-2", params: { reason: null, grantRoot: null } }),
    );
    app.renderNow();

    assert.match(screenText(app), /文件修改审批/);
    assert.match(screenText(app), /src\/approved\.ts/);
    assert.match(screenText(app), /\+ new/);
  });

  it("copies an active mouse selection on Ctrl+C instead of declining the dialog", async () => {
    const harness = await makeApp();
    const { backend, app, terminal } = harness;

    // Put text in the Editor first: while a dialog is open every letter belongs to it.
    terminal.type("selectable draft");
    app.renderNow();
    backend.emit(approval(1));
    app.renderNow();

    // Drag-select the draft: the selection copy wins over the dialog's Esc.
    const row = screenRows(app).findIndex((line) => line.includes("selectable draft"));
    assert.ok(row >= 0);

    terminal.feed(`\x1b[<0;3;${String(row + 1)}M`);
    terminal.feed(`\x1b[<32;18;${String(row + 1)}M`);
    terminal.feed(`\x1b[<0;18;${String(row + 1)}m`);
    terminal.feed("\x03");
    app.renderNow();

    assert.deepEqual(answers(harness), [], "the selection copy takes precedence over the dialog's Esc");
    assert.match(screenText(app), /echo request-1/, "the dialog is still open");
  });

  it("clears pending approvals when the backend exits, without writing replies", async () => {
    const harness = await makeApp();
    const { backend, app } = harness;

    backend.emit(approval(1));
    app.renderNow();

    backend.emit({ type: "backend-exited", expected: false, code: 1, signal: null });
    await harness.exit;

    assert.deepEqual(answers(harness), [], "disconnect cleanup is local-only");
    assert.equal(harness.backend.shutdownCalls, 1);
  });
});