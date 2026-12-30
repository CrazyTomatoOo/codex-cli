import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit } from "../src/ui/app.js";
import type { StreamItem } from "../src/backend/backend.js";
import { FakeConnection } from "./helpers/fake-connection.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

/**
 * The force-follow whitelist (`performance-and-windowing.md` §3.2-§3.3).
 *
 * Only four situations may yank the reader back to the bottom: a normal new `turn/start`,
 * an explicit back-to-latest action, a session switch/restore's first render, and an
 * explicit "jump to latest" from the collapse UI. Everything else — a mid-Turn steer, a
 * streaming delta, reconnect reconciliation — must keep the reader where they are and rely
 * on pi-tui's native `scrollToEndIndicator` as the only hint.
 */

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;
const ESC = "\x1b";
const ctrlHome = `${ESC}[1;5H`;
const wheelUp = `${ESC}[<64;50;10M`;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly connection: FakeConnection;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const rows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line).trimEnd());
const screenText = (app: App): string => rows(app).join("\n");

async function makeApp(): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(100, 30);
  const backend = new FakeBackend();
  const connection = new FakeConnection();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/26-windowing",
    packageVersion: "0.0.1",
    clock,
    connection,
    termProgram: "iTerm.app",
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, connection, exit };
}

const userMessage = (id: string, text: string): StreamItem => ({ kind: "user-message", id, text });
const command = (id: string, text: string): StreamItem => ({
  kind: "command",
  id,
  command: text,
  cwd: null,
  status: "completed",
  aggregatedOutput: `out ${text}`,
  exitCode: 0,
  durationMs: 10,
  raw: {
    type: "commandExecution",
    id,
    command: text,
    cwd: null,
    status: "completed",
    aggregatedOutput: `out ${text}`,
    exitCode: 0,
    durationMs: 10,
  },
});

function streamTurn(harness: Harness, index: number, items: readonly StreamItem[] = []): void {
  const turnId = `turn-${String(index)}`;
  const payload = items.length === 0 ? [userMessage(`u-${String(index)}`, `请处理第 ${String(index)} 项`)] : items;
  harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId });
  for (const item of payload) harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId, item });
  for (const item of payload) harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId, item });
  harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId, status: "completed" });
}

function fill(harness: Harness, count = 40): void {
  for (let index = 1; index <= count; index++) {
    streamTurn(harness, index, [userMessage(`u-${index}`, `请处理第 ${String(index)} 项`), command(`c-${index}`, `run ${String(index)}`)]);
  }
  harness.app.renderNow();
}

/** Scrolls the reader into the middle of the transcript, away from the bottom. */
function readAbove(harness: Harness): string[] {
  harness.app.renderNow();
  harness.terminal.feed(ctrlHome);
  harness.app.renderNow();
  harness.terminal.feed(`${ESC}[6~`);
  harness.app.renderNow();
  for (let index = 0; index < 6; index++) harness.terminal.feed(wheelUp);
  harness.app.renderNow();
  return rows(harness.app).slice(0, 8);
}

describe("force-follow whitelist", () => {
  it("does not move a reader above the fold for a mid-Turn steer", async () => {
    const harness = await makeApp();
    fill(harness, 40);
    const reading = readAbove(harness);
    assert.match(reading.join("\n"), /请处理第/u, "the reader is looking at real Turns");

    // A running Turn makes Enter a steer instead of a new Turn.
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-active" });
    harness.terminal.type("插一句");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.steers.length, 1, "the message went out as a steer");
    assert.deepEqual(rows(harness.app).slice(0, 8), reading, "the reader's rows stay put");
  });

  it("does not move a reader above the fold for a streaming delta", async () => {
    const harness = await makeApp();
    fill(harness, 40);
    const reading = readAbove(harness);

    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-stream" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-stream",
      item: { kind: "agent-message", id: "a-1", text: "" },
    });
    for (let index = 0; index < 5; index++) {
      harness.backend.emit({
        type: "agent-message-delta",
        threadId: THREAD.threadId,
        turnId: "turn-stream",
        itemId: "a-1",
        delta: `流式增量 ${String(index)}\n`,
      });
    }
    harness.app.renderNow();

    assert.deepEqual(rows(harness.app).slice(0, 8), reading, "streaming never pulls the viewport");
  });

  it("does not move a reader above the fold during reconnect reconciliation", async () => {
    const harness = await makeApp();
    fill(harness, 40);
    const reading = readAbove(harness);

    harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1 });
    harness.app.renderNow();
    harness.connection.setState("connected");
    harness.backend.respond("thread/read", { thread: { id: THREAD.threadId, status: { type: "idle" } } });
    harness.backend.respond("thread/turns/list", { data: [], itemsRevision: null, nextCursor: null, backwardsCursor: null });
    await harness.connection.restore({
      backend: harness.backend,
      epoch: harness.connection.connectionEpoch,
      previousThreadId: THREAD.threadId,
    });
    await flush();
    harness.app.renderNow();

    // Row 0 carries the right-aligned "连接已恢复" flash and the disappearing connection
    // banner gives the viewport one extra row, so the anchor is the rows in between.
    assert.deepEqual(rows(harness.app).slice(1, 8), reading.slice(1, 8), "reconciliation keeps the reading anchor");
  });

  it("jumps to the bottom when the user submits a normal new Turn", async () => {
    const harness = await makeApp();
    fill(harness, 40);
    const reading = readAbove(harness);

    harness.terminal.type("新的问题");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.turns.length, 1, "a normal turn/start went out");
    // The backend echo would add the user card; what this seam proves is the jump itself.
    assert.match(screenText(harness.app), /run 40/u, "the viewport jumped back to the newest Turn");
    assert.doesNotMatch(screenText(harness.app), /请处理第 3 项/u, "the old reading position is gone");
  });
});