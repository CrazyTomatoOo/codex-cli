import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { BackendEvent, StartTurnInput } from "../src/backend/backend.js";
import { RpcError } from "../src/protocol/rpc-client.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { findKeybindingAction } from "../src/ui/keybinding-actions.js";
import { findSlashCommand } from "../src/ui/slash-commands.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { FakeConnection } from "./helpers/fake-connection.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly connection: FakeConnection;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(100, 40);
  const backend = new FakeBackend();
  const connection = new FakeConnection();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/25-reconnect",
    packageVersion: "0.0.1",
    clock,
    connection,
    termProgram: "iTerm.app",
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, connection, exit };
}

async function quit(harness: Harness): Promise<void> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  await harness.exit;
}

function clickAt(harness: Harness, column: number, row: number): void {
  const x = column + 1;
  const y = row + 1;
  harness.terminal.feed(`\x1b[<0;${x};${y}M`);
  harness.terminal.feed(`\x1b[<0;${x};${y}m`);
}

function locate(app: App, needle: string): { row: number; column: number } {
  const rows = screenRows(app);
  for (let row = 0; row < rows.length; row++) {
    const index = rows[row]!.indexOf(needle);
    if (index >= 0) return { row, column: visibleWidth(rows[row]!.slice(0, index)) };
  }
  throw new Error(`text not found in frame: ${needle}`);
}

function approval(requestId: number): Extract<BackendEvent, { type: "approval-request" }> {
  return {
    type: "approval-request",
    method: "item/commandExecution/requestApproval",
    requestId,
    kind: "command",
    threadId: THREAD.threadId,
    turnId: "turn-1",
    itemId: `item-${String(requestId)}`,
    params: { kind: "command", command: `echo ${String(requestId)}`, availableDecisions: null },
  };
}

async function reconnect(harness: Harness): Promise<void> {
  harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1, retryAtMs: harness.clock.now() + 1_000 });
  harness.app.renderNow();
  harness.connection.setState("connected");
  harness.app.renderNow();
  await harness.connection.restore({
    backend: harness.backend,
    epoch: harness.connection.connectionEpoch,
    previousThreadId: THREAD.threadId,
  });
  await flush();
  harness.app.renderNow();
}

/**
 * The status now rides on the resume reply (`reconnect-and-retry.md` §3.2, C1), so the fake
 * reports it there and only `thread/turns/list` is scripted.
 */
function respondReconcile(
  backend: FakeBackend,
  options: { status?: string; turns?: readonly unknown[] } = {},
): void {
  backend.threadStatus = options.status ?? "idle";
  backend.respond("thread/turns/list", { data: options.turns ?? [], itemsRevision: null, nextCursor: null, backwardsCursor: null });
}

function emitReconcile(harness: Harness, options: { status?: string; turns?: readonly unknown[] } = {}): void {
  respondReconcile(harness.backend, options);
}

describe("app disconnect behaviour", () => {
  it("enqueues drafts while disconnected and keeps them paused after reconnect", async () => {
    const harness = await makeApp();

    harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1, retryAtMs: harness.clock.now() + 1_000 });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /连接已断开，正在重连… 第 1\/5 次/);
    assert.match(screenText(harness.app), /可正常输入草稿/);

    harness.terminal.type("draft while down");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.turns.length, 0, "no RPC is attempted while disconnected");
    assert.match(screenText(harness.app), /draft while down/, "the draft is visibly queued");
    assert.match(screenText(harness.app), /待发/);

    harness.connection.setState("connected");
    harness.app.renderNow();

    assert.doesNotMatch(screenText(harness.app), /连接已断开，正在重连/);
    assert.match(screenText(harness.app), /连接已恢复 · 1 条消息待发送/);
    assert.match(screenText(harness.app), /\[发送\]/);
    assert.equal(harness.backend.turns.length, 0, "the queued draft is never sent automatically");

    await quit(harness);
  });

  it("closes every approval modal locally, restores Editor focus and records the count", async () => {
    const harness = await makeApp();
    harness.backend.emit(approval(7));
    harness.app.renderNow();
    assert.match(screenText(harness.app), /echo 7/);
    assert.equal(harness.backend.serverRequestAnswers.length, 0);

    harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1, retryAtMs: harness.clock.now() + 1_000 });
    await flush();
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.doesNotMatch(text, /echo 7/, "the dialog is gone");
    assert.match(text, /连接断开：1 个未完成的审批\/提问已关闭/);
    assert.equal(harness.backend.serverRequestAnswers.length, 0, "localOnly writes no reply to the dead connection");

    harness.terminal.type("editor is still focused");
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /editor is still focused/, "focus returned to the Editor");
    harness.terminal.feed("\x1b"); // clear the probe draft before the quit command

    await quit(harness);
  });
});

describe("app reconnect reconciliation", () => {
  it("marks unconfirmed spinners interrupted, backfills missing items and adds the divider", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-7" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      item: { kind: "agent-message", id: "a1", text: "" },
    });
    harness.backend.emit({
      type: "agent-message-delta",
      threadId: THREAD.threadId,
      turnId: "turn-7",
      itemId: "a1",
      delta: "partial answer",
    });
    harness.app.renderNow();
    emitReconcile(harness, {
      status: "idle",
      turns: [
        {
          id: "turn-7",
          status: "interrupted",
          items: [
            { type: "agentMessage", id: "a1", text: "partial answer" },
            { type: "agentMessage", id: "a9", text: "late answer" },
          ],
          error: null,
        },
      ],
    });
    await reconnect(harness);

    const text = screenText(harness.app);
    // reconnect-and-retry.md §3.2: the disconnect state is distinct from a user interrupt.
    assert.match(text, /已中断（连接断开）/, "the unconfirmed spinner is marked disconnected-interrupted");
    assert.match(text, /late answer/, "the item missed during the disconnect is backfilled");
    assert.match(text, /── 连接曾中断，已自动重连并恢复会话 ──/);
    assert.match(text, /空闲/);

    await quit(harness);
  });

  it("reconciles from the resume reply without an extra thread/read (C1)", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-9" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-9",
      item: { kind: "agent-message", id: "a9", text: "" },
    });
    harness.app.renderNow();
    emitReconcile(harness, {
      status: "active",
      turns: [
        {
          id: "turn-9",
          status: "inProgress",
          items: [{ type: "agentMessage", id: "a9", text: "", status: "inProgress" }],
          error: null,
        },
      ],
    });
    await reconnect(harness);

    const methods = harness.backend.requests.map((request) => request.method);
    assert.equal(methods.includes("thread/read"), false, "the resume reply already carried thread.status");
    assert.equal(methods.filter((method) => method === "thread/turns/list").length, 1);
    assert.match(screenText(harness.app), /运行中/, "the status from the resume reply re-claimed the Turn");

    await quit(harness);
  });

  it("re-claims a server-confirmed running turn instead of interrupting it", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-8" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-8",
      item: { kind: "agent-message", id: "a2", text: "" },
    });
    harness.app.renderNow();
    emitReconcile(harness, {
      status: "active",
      turns: [
        {
          id: "turn-8",
          status: "inProgress",
          items: [{ type: "agentMessage", id: "a2", text: "", status: "inProgress" }],
          error: null,
        },
      ],
    });
    await reconnect(harness);

    const text = screenText(harness.app);
    assert.doesNotMatch(text, /（已中断）/, "the server-confirmed spinner keeps running");
    assert.doesNotMatch(text, /── 连接曾中断/);
    assert.match(text, /运行中/);

    await quit(harness);
  });

  it("promotes a matched optimistic steer and marks an unmatched one undelivered", async () => {
    const harness = await makeApp();
    harness.backend.steerHandler = () => new Promise(() => {});
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });

    harness.terminal.type("steer one");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /发送中/);

    const matchedClientId = harness.backend.steers[0]?.clientUserMessageId;
    assert.ok(matchedClientId);
    harness.backend.threadStatus = "idle";
    harness.backend.respond("thread/turns/list", {
      data: [
        {
          id: "turn-1",
          status: "interrupted",
          items: [{ type: "userMessage", id: "u-1", clientId: matchedClientId, content: [{ type: "text", text: "steer one" }] }],
          error: null,
        },
      ],
    });
    await reconnect(harness);
    assert.doesNotMatch(screenText(harness.app), /发送中/);
    assert.match(screenText(harness.app), /steer one/);
    const matches = screenText(harness.app).split("steer one").length - 1;
    assert.equal(matches, 1, "the promoted card is bound to the server item, not duplicated");

    // A second steer arrives during another disconnect and never reaches the server.
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-2" });
    harness.terminal.type("lost steer");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();
    harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1 });
    harness.connection.setState("connected");
    respondReconcile(harness.backend, { status: "idle", turns: [] });
    await harness.connection.restore({
      backend: harness.backend,
      epoch: harness.connection.connectionEpoch,
      previousThreadId: THREAD.threadId,
    });
    await flush();
    harness.app.renderNow();

    assert.match(screenText(harness.app), /发送失败（断连未送达）/);
    assert.match(screenText(harness.app), /\[重新发送\]/);

    const resend = locate(harness.app, "[重新发送]");
    clickAt(harness, resend.column, resend.row);
    await flush();
    await flush();
    harness.app.renderNow();
    assert.equal(harness.backend.turns.at(-1)?.text, "lost steer", "the click re-sends as a normal start");
    assert.doesNotMatch(screenText(harness.app), /发送失败（断连未送达）/);

    await quit(harness);
  });
});

describe("app failed-turn retry", () => {
  async function failedTurn(harness: Harness, text: string, images: readonly string[] = []): Promise<void> {
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-3" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-3",
      item: { kind: "user-message", id: "u3", text, images },
    });
    harness.backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: "turn-3",
      status: "failed",
      errorMessage: "unexpected status 401 Unauthorized",
      errorDetails: { codexErrorInfo: '{"httpConnectionFailed":{"httpStatusCode":401}}' },
    });
    harness.app.renderNow();
  }

  it("clicking [重试] sends exactly one new turn/start with the original input", async () => {
    const harness = await makeApp();
    await failedTurn(harness, "fix it", ["/tmp/a.png"]);

    const retry = locate(harness.app, "[重试]");
    clickAt(harness, retry.column, retry.row);
    await flush();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.turns.length, 1, "exactly one new Turn was started");
    const sent = harness.backend.turns[0] as StartTurnInput;
    assert.equal(sent.text, "fix it");
    assert.deepEqual(sent.input, [
      { type: "text", text: "fix it", text_elements: [] },
      { type: "localImage", path: "/tmp/a.png" },
    ]);
    assert.match(sent.clientUserMessageId ?? "", /^[0-9a-f-]{36}$/, "a fresh clientUserMessageId is generated");
    assert.match(screenText(harness.app), /\[已重试 →\]/);

    const again = locate(harness.app, "[已重试 →]");
    clickAt(harness, again.column, again.row);
    await flush();
    harness.app.renderNow();
    assert.equal(harness.backend.turns.length, 1, "the locked button never sends a second RPC");
    assert.match(screenText(harness.app), /已定位到重试产生的 Turn/);

    await quit(harness);
  });

  it("refuses retry while a Turn is running or the connection is down, and never targets interrupted", async () => {
    const running = await makeApp();
    await failedTurn(running, "retry me");
    running.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-4" });
    running.app.renderNow();
    running.terminal.type("/retry");
    running.terminal.pressEnter();
    await flush();
    running.app.renderNow();
    assert.equal(running.backend.turns.length, 0, "no retry while a Turn is running");
    assert.match(screenText(running.app), /当前有 Turn 正在运行/);

    const down = await makeApp();
    await failedTurn(down, "retry me");
    down.connection.setState("reconnecting", { phase: "waiting", attempt: 1 });
    down.app.renderNow();
    down.terminal.type("/retry");
    down.terminal.pressEnter();
    await flush();
    down.app.renderNow();
    assert.equal(down.backend.turns.length, 0, "no retry is cached for after reconnect");
    assert.match(screenText(down.app), /连接断开中，请等待重连成功后再重试/);

    const interrupted = await makeApp();
    interrupted.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-i" });
    interrupted.backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: "turn-i",
      status: "interrupted",
    });
    interrupted.app.renderNow();
    interrupted.terminal.type("/retry");
    interrupted.terminal.pressEnter();
    await flush();
    interrupted.app.renderNow();
    assert.equal(interrupted.backend.turns.length, 0, "an interrupted Turn is never re-run by /retry");
    assert.match(screenText(interrupted.app), /没有可重试的失败 Turn/);
    assert.doesNotMatch(screenText(interrupted.app), /\[重试\]/, "interrupted cards never show retry");

    await quit(running);
    await quit(down);
    await quit(interrupted);
  });
});

describe("app desktop notifications", () => {
  it("notifies on reconnect exhaustion and on a modal arrival while unfocused", async () => {
    const harness = await makeApp();
    harness.terminal.feed("\x1b[O"); // focus reporting is supported, window reports unfocused
    harness.connection.setState("offline-error", { attempt: 5, offlineReason: "exhausted" });
    harness.backend.emit(approval(9));
    harness.app.renderNow();

    const writes = harness.terminal.all();
    assert.match(writes, /\x1b\]9;Codex TUI · 连接断开：/);
    assert.match(writes, /\x1b\]9;Codex TUI · 审批请求：/);
    assert.equal(writes.split("Codex TUI · 审批请求：").length - 1, 1, "one notification per modal arrival");

    harness.backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 9 });
    await quit(harness);
  });

  it("sends nothing when focus reporting is unsupported or desktop notifications are off", async () => {
    const noFocus = await makeApp();
    noFocus.connection.setState("offline-error", { attempt: 5, offlineReason: "exhausted" });
    noFocus.backend.emit(approval(10));
    noFocus.app.renderNow();
    // The breaker notification is still valid without focus reporting: only modal arrivals need it.
    assert.match(noFocus.terminal.all(), /Codex TUI · 连接断开/);
    assert.doesNotMatch(noFocus.terminal.all(), /Codex TUI · 审批请求/);
    noFocus.backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 10 });

    const disabled = await makeApp({ desktopNotifications: false });
    disabled.terminal.feed("\x1b[O");
    disabled.connection.setState("offline-error", { attempt: 5, offlineReason: "exhausted" });
    disabled.backend.emit(approval(11));
    disabled.app.renderNow();
    assert.doesNotMatch(disabled.terminal.all(), /\x1b\]9;/);
    disabled.backend.emit({ type: "server-request-resolved", threadId: THREAD.threadId, requestId: 11 });

    await quit(noFocus);
    await quit(disabled);
  });
});

describe("app reconnect entry points", () => {
  it("wires /reconnect and the banner's retry entry to the connection controller", async () => {
    const harness = await makeApp();
    harness.connection.setState("offline-error", { attempt: 5, offlineReason: "exhausted" });
    harness.app.renderNow();

    const retry = locate(harness.app, "[立即重连]");
    clickAt(harness, retry.column, retry.row);
    await flush();
    assert.equal(harness.connection.reconnectCalls, 1);

    harness.terminal.type("/reconnect");
    harness.terminal.pressEnter();
    await flush();
    assert.equal(harness.connection.reconnectCalls, 2);

    harness.connection.setState("reconnecting", { phase: "waiting", attempt: 1 });
    harness.app.renderNow();
    const now = locate(harness.app, "[立即重试]");
    clickAt(harness, now.column, now.row);
    await flush();
    assert.equal(harness.connection.reconnectCalls, 3);
    const stop = locate(harness.app, "[停止重连]");
    clickAt(harness, stop.column, stop.row);
    await flush();
    assert.equal(harness.connection.stopCalls, 1);

    assert.equal(findSlashCommand("reconnect")?.name, "reconnect");
    assert.equal(findSlashCommand("retry")?.name, "retry");
    assert.deepEqual(findKeybindingAction("codex.reconnect")?.defaultKeys, []);

    await quit(harness);
  });
});

describe("app reconnect restore edge cases", () => {
  it("keeps a read-only session read-only after reconnect (never thread/resume again)", async () => {
    const harness = await makeApp();
    harness.backend.resumeError = new RpcError(-32600, "thread already has an active writer");
    harness.backend.respond("thread/turns/list", {
      data: [
        {
          id: "t1",
          status: "completed",
          itemsView: "full",
          items: [{ type: "userMessage", id: "t1-user", clientId: null, content: [{ type: "text", text: "READONLY CONTENT", text_elements: [] }] }],
          error: null,
          startedAt: 1,
          completedAt: 2,
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.terminal.type(`/resume ${THREAD.threadId}`);
    harness.terminal.pressEnter();
    await flush();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /只读查看历史/);

    harness.terminal.type("2"); // read-only view
    await flush();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /只读模式 · 仅供浏览历史/);
    assert.equal(harness.backend.resumeCalls.length, 1);

    await reconnect(harness);
    assert.equal(
      harness.backend.resumeCalls.length,
      1,
      "a read-only session never calls thread/resume on reconnect",
    );
    assert.match(screenText(harness.app), /只读模式 · 仅供浏览历史/);
    assert.match(screenText(harness.app), /READONLY CONTENT/);

    await quit(harness);
  });

  it("refreshes a read-only session's history from thread/turns/list after reconnect (A1)", async () => {
    const harness = await makeApp();
    harness.backend.resumeError = new RpcError(-32600, "thread already has an active writer");
    const readOnlyPage = (items: readonly Record<string, unknown>[]): Record<string, unknown> => ({
      data: [{ id: "t1", status: "completed", itemsView: "full", items, error: null, startedAt: 1, completedAt: 2 }],
      nextCursor: null,
      backwardsCursor: null,
    });
    harness.backend.respond(
      "thread/turns/list",
      readOnlyPage([
        { type: "userMessage", id: "t1-user", clientId: null, content: [{ type: "text", text: "READONLY CONTENT", text_elements: [] }] },
      ]),
    );
    harness.terminal.type(`/resume ${THREAD.threadId}`);
    harness.terminal.pressEnter();
    await flush();
    await flush();
    harness.app.renderNow();
    harness.terminal.type("2"); // read-only view
    await flush();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /只读模式 · 仅供浏览历史/);
    assert.equal(harness.backend.resumeCalls.length, 1);

    // The server kept working during the disconnect: the refresh page now has an answer.
    harness.backend.respond(
      "thread/turns/list",
      readOnlyPage([
        { type: "userMessage", id: "t1-user", clientId: null, content: [{ type: "text", text: "READONLY CONTENT", text_elements: [] }] },
        { type: "agentMessage", id: "t1-agent", text: "ANSWER DURING DISCONNECT" },
      ]),
    );
    await reconnect(harness);

    assert.equal(harness.backend.resumeCalls.length, 1, "still no thread/resume in a read-only session");
    const paging = harness.backend.requests.filter((request) => request.method === "thread/turns/list");
    assert.deepEqual(paging.at(-1)?.params, {
      threadId: THREAD.threadId,
      limit: 2,
      sortDirection: "desc",
      itemsView: "full",
    });
    const text = screenText(harness.app);
    assert.match(text, /ANSWER DURING DISCONNECT/, "the disconnect window's items are merged into history");
    assert.match(text, /READONLY CONTENT/, "the already loaded item is not duplicated away");
    assert.equal((text.match(/READONLY CONTENT/g) ?? []).length, 1, "the refresh never duplicates loaded items");
    assert.match(text, /只读模式 · 仅供浏览历史/, "the session stays read-only");

    await quit(harness);
  });

  it("keeps the timeline as a snapshot and offers a new session when the thread is gone", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-9" });
    harness.backend.emit({
      type: "item-started",
      threadId: THREAD.threadId,
      turnId: "turn-9",
      item: { kind: "user-message", id: "u9", text: "SNAPSHOT CONTENT" },
    });
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-9", status: "completed" });
    harness.backend.resumeError = new RpcError(-32600, "no rollout found for thread id 123");
    harness.app.renderNow();

    await reconnect(harness);

    const text = screenText(harness.app);
    assert.match(text, /SNAPSHOT CONTENT/, "the local timeline is not cleared");
    assert.match(text, /只读快照/);
    assert.match(text, /\[开启新会话\]/);

    const newSession = locate(harness.app, "[开启新会话]");
    clickAt(harness, newSession.column, newSession.row);
    await flush();
    await flush();
    harness.app.renderNow();
    assert.equal(harness.backend.startThreadCalls, 1, "the banner entry starts a clean new session");
    assert.doesNotMatch(screenText(harness.app), /\[开启新会话\]/);

    await quit(harness);
  });
});
