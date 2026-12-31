import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { ThreadStartInfo } from "../src/backend/backend.js";
import { createApp, type App, type AppExit } from "../src/ui/app.js";
import { RpcError } from "../src/protocol/rpc-client.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const INITIAL_THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";
const RESUMED_THREAD = "01c3d761-9004-7892-bd68-22997978cdaa";
const NEW_THREAD = "01b2c761-9004-7892-bd68-22997978cdaa";

const THREAD_INFO: ThreadStartInfo = {
  threadId: INITIAL_THREAD,
  cwd: CWD,
  model: "gpt-6.3-astra",
  reasoningEffort: "medium",
  approvalPolicy: "on-request",
  sandbox: "read-only",
  historyMode: "paginated",
  modelProvider: "openai",
};

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function makeApp(threadInfo: ThreadStartInfo = THREAD_INFO): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(80, 24);
  const backend = new FakeBackend({ threadInfo });
  const app = createApp({
    terminal,
    backend,
    threadInfo,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: null,
    packageVersion: "0.0.1",
    clock,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const screenText = (app: App): string =>
  app.screenLines().map((line) => stripTerminalSequences(line)).join("\n");

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));

/** Row plus display column (0-based) of the first occurrence of `needle`. */
function locate(app: App, needle: string): { row: number; column: number } {
  const rows = screenRows(app);
  for (let row = 0; row < rows.length; row++) {
    const index = (rows[row] ?? "").indexOf(needle);
    if (index >= 0) return { row, column: visibleWidth((rows[row] ?? "").slice(0, index)) };
  }
  throw new Error(`text not found in frame: ${needle}\n${rows.join("\n")}`);
}

function clickAt(harness: Harness, target: { row: number; column: number }): void {
  const x = target.column + 1;
  const y = target.row + 1;
  harness.terminal.feed(`\x1b[<0;${String(x)};${String(y)}M`);
  harness.terminal.feed(`\x1b[<0;${String(x)};${String(y)}m`);
}

async function slash(harness: Harness, command: string): Promise<void> {
  harness.terminal.type(command);
  harness.terminal.pressEnter();
  await flush();
  await flush();
  harness.app.renderNow();
}

async function key(harness: Harness, data: string): Promise<void> {
  harness.terminal.feed(data);
  await flush();
  await flush();
  harness.app.renderNow();
}

async function quit(harness: Harness): Promise<void> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  await harness.exit;
}

function pickerRow(threadId: string, preview: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: threadId,
    preview,
    cwd: CWD,
    updatedAt: 820,
    modelProvider: "openai",
    model: "gpt-6.3-astra",
    historyMode: "paginated",
    ...overrides,
  };
}

function historyTurn(id: string, marker: string): Record<string, unknown> {
  return {
    id,
    status: "completed",
    itemsView: "full",
    items: [
      {
        type: "userMessage",
        id: `${id}-user`,
        clientId: null,
        content: [{ type: "text", text: marker, text_elements: [] }],
      },
    ],
    error: null,
    startedAt: 1,
    completedAt: 2,
  };
}

function page(turns: Record<string, unknown>[], nextCursor: string | null = null): Record<string, unknown> {
  return { data: turns, nextCursor, backwardsCursor: null };
}

describe("session app: /resume picker", () => {
  it("opens a centered picker with the exact thread/list request and Esc leaves the session untouched", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/list", page([pickerRow("thread-picked", "resume this session")]));

    await slash(harness, "/resume");

    const screen = screenText(harness.app);
    assert.match(screen, /恢复会话/);
    assert.match(screen, /resume this session/);
    assert.equal(harness.backend.resumeCalls.length, 0);
    assert.deepEqual(harness.backend.requests, [
      {
        method: "thread/list",
        params: {
          sortKey: "updated_at",
          sortDirection: "desc",
          limit: 20,
          archived: false,
          useStateDbOnly: true,
          cwd: CWD,
        },
      },
    ]);

    await key(harness, "\x1b");
    const afterClose = screenText(harness.app);
    assert.equal(afterClose.includes("resume this session"), false);
    assert.match(afterClose, new RegExp(`Thread ${INITIAL_THREAD.slice(0, 8)}`));
    assert.equal(harness.backend.resumeCalls.length, 0, "Esc never switches sessions");
    assert.equal(harness.backend.forkCalls.length, 0);

    await quit(harness);
  });

  it("refuses /resume, /new and /resume <id> while a Turn is active", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: INITIAL_THREAD, turnId: "turn-live" });
    harness.app.renderNow();

    harness.backend.respond("thread/list", page([pickerRow("thread-picked", "must not appear")]));
    await slash(harness, "/resume");
    assert.match(screenText(harness.app), /请先等待当前 Turn 完成或中断后再切换会话/);
    assert.equal(harness.backend.requests.length, 0, "no thread/list while a Turn runs");

    await slash(harness, "/new");
    assert.equal(harness.backend.startThreadCalls, 0);

    await slash(harness, `/resume ${RESUMED_THREAD}`);
    assert.equal(harness.backend.resumeCalls.length, 0);

    await quit(harness);
  });
});

describe("session app: two-step restore", () => {
  it("restores, reverses the page locally, renders ascending and adopts the resumed thread", async () => {
    const harness = await makeApp();
    harness.backend.respond(
      "thread/turns/list",
      page([historyTurn("turn-2", "NEWEST TURN"), historyTurn("turn-1", "OLDEST TURN")]),
    );

    await slash(harness, `/resume ${RESUMED_THREAD}`);

    assert.deepEqual(harness.backend.resumeCalls, [{ threadId: RESUMED_THREAD, options: undefined }]);
    assert.deepEqual(harness.backend.requests.at(-1), {
      method: "thread/turns/list",
      params: { threadId: RESUMED_THREAD, limit: 5, sortDirection: "desc", itemsView: "full" },
    });

    const screen = screenText(harness.app);
    assert.ok(screen.indexOf("OLDEST TURN") >= 0, "the restored page is rendered");
    assert.ok(screen.indexOf("NEWEST TURN") >= 0);
    assert.ok(
      screen.indexOf("OLDEST TURN") < screen.indexOf("NEWEST TURN"),
      "descending wire order is reversed to ascending timeline order",
    );
    assert.match(screen, /Thread 01c3d761/, "the footer adopts the resumed thread");

    await quit(harness);
  });

  it("positions the first frame at the newest end of a long restored history", async () => {
    const harness = await makeApp();
    const descending = Array.from({ length: 12 }, (_, index) =>
      historyTurn(`turn-${11 - index}`, `MARKER-${11 - index}`),
    );
    harness.backend.respond("thread/turns/list", page(descending));

    await slash(harness, `/resume ${RESUMED_THREAD}`);

    const screen = screenText(harness.app);
    assert.match(screen, /MARKER-11/, "the newest restored turn is visible after first render");
    assert.equal(screen.includes("MARKER-0"), false, "the oldest turns are above the viewport");
    assert.equal(screen.includes("加载更早 5 轮"), false, "the top entry is above the viewport when pinned to the end");

    await quit(harness);
  });
});

describe("session app: restore conflicts", () => {
  it("active-writer -> read-only views history without resuming again and blocks sending", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "busy session")]));
    harness.backend.resumeError = new RpcError(
      -32600,
      `thread ${RESUMED_THREAD} already has an active writer`,
    );

    await slash(harness, "/resume");
    await key(harness, "\r");

    const dialog = screenText(harness.app).replace(/\s+/g, " ");
    assert.match(dialog, /分叉一份副本继续/);
    assert.match(dialog, /只读查看历史/);
    assert.match(dialog, /取消/);
    assert.match(dialog, /active writer/);

    harness.backend.respond("thread/turns/list", page([historyTurn("t1", "READONLY CONTENT")]));
    await key(harness, "2");

    const readOnlyScreen = screenText(harness.app);
    assert.match(readOnlyScreen, /只读模式/);
    assert.match(readOnlyScreen, /READONLY CONTENT/);
    assert.equal(harness.backend.resumeCalls.length, 1, "the failed resume is the only writer attempt");
    assert.equal(harness.backend.forkCalls.length, 0);

    harness.terminal.type("hello");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();
    assert.equal(harness.backend.turns.length, 0, "read-only never sends a turn/start");
    assert.match(screenText(harness.app), /只读模式不可发送消息/);

    // /fork is the writable escape hatch: it creates a copy and continues there.
    harness.backend.respond("thread/turns/list", page([historyTurn("t1", "FORKED CONTENT")]));
    await slash(harness, "/fork");
    assert.equal(harness.backend.forkCalls[0]?.threadId, RESUMED_THREAD);
    assert.match(screenText(harness.app), /FORKED CONTENT/);
    assert.equal(
      screenText(harness.app).includes("只读模式 · 仅供浏览历史"),
      false,
      "the read-only banner is gone after the fork",
    );

    harness.terminal.type("after fork");
    harness.terminal.pressEnter();
    await flush();
    assert.deepEqual(harness.backend.turns.map((turn) => turn.text), ["after fork"]);

    await quit(harness);
  });

  it("active-writer -> fork enters the new thread writable and keeps the history", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "busy session")]));
    harness.backend.resumeError = new RpcError(-32600, "thread already has an active writer");

    await slash(harness, "/resume");
    await key(harness, "\r");
    harness.backend.respond("thread/turns/list", page([historyTurn("t1", "FORKED CONTENT")]));
    await key(harness, "1");

    assert.equal(harness.backend.forkCalls[0]?.threadId, RESUMED_THREAD);
    const screen = screenText(harness.app);
    assert.match(screen, /FORKED CONTENT/);
    assert.match(screen, /已分叉为新会话/);
    assert.equal(screen.includes("只读模式"), false);

    harness.terminal.type("continue in fork");
    harness.terminal.pressEnter();
    await flush();
    assert.deepEqual(harness.backend.turns.map((turn) => turn.text), ["continue in fork"]);

    await quit(harness);
  });

  it("active-writer -> cancel leaves the original session untouched", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "busy session")]));
    harness.backend.resumeError = new RpcError(-32600, "thread already has an active writer");

    await slash(harness, "/resume");
    await key(harness, "\r");
    await key(harness, "\x1b");

    const screen = screenText(harness.app);
    assert.equal(screen.includes("只读查看历史"), false, "the dialog is closed");
    assert.equal(harness.backend.forkCalls.length, 0);
    assert.equal(harness.backend.resumeCalls.length, 1);
    assert.match(screen, new RegExp(`Thread ${INITIAL_THREAD.slice(0, 8)}`));

    await quit(harness);
  });

  it("modelProviderMismatch -> retry passes the current provider explicitly", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "provider mismatch")]));
    harness.backend.resumeError = new RpcError(-32600, "model provider mismatch", {
      type: "modelProviderMismatch",
    });

    await slash(harness, "/resume");
    await key(harness, "\r");
    const dialog = screenText(harness.app);
    assert.match(dialog, /以当前 provider 重试恢复/);
    assert.match(dialog, /分叉副本继续/);
    assert.match(dialog, /只读查看历史/);

    harness.backend.resumeError = undefined;
    harness.backend.respond("thread/turns/list", page([historyTurn("t1", "RETRIED CONTENT")]));
    await key(harness, "1");

    assert.deepEqual(harness.backend.resumeCalls[1], {
      threadId: RESUMED_THREAD,
      options: { modelProvider: "openai" },
    });
    const screen = screenText(harness.app);
    assert.match(screen, /RETRIED CONTENT/);
    assert.match(screen, /Thread 01c3d761/);
    assert.equal(screen.includes("只读模式"), false);

    await quit(harness);
  });
});

describe("session app: provider mismatch alternatives", () => {
  it("routes the provider dialog's fork and read-only choices", async () => {
    const forkHarness = await makeApp();
    forkHarness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "provider mismatch")]));
    forkHarness.backend.resumeError = new RpcError(-32600, "model provider mismatch", {
      type: "modelProviderMismatch",
    });
    await slash(forkHarness, "/resume");
    await key(forkHarness, "\r");
    forkHarness.backend.respond("thread/turns/list", page([historyTurn("t1", "PROVIDER FORK CONTENT")]));
    await key(forkHarness, "2");
    assert.equal(forkHarness.backend.forkCalls[0]?.threadId, RESUMED_THREAD);
    assert.match(screenText(forkHarness.app), /PROVIDER FORK CONTENT/);
    assert.equal(screenText(forkHarness.app).includes("只读模式 · 仅供浏览历史"), false);
    await quit(forkHarness);

    const readOnlyHarness = await makeApp();
    readOnlyHarness.backend.respond("thread/list", page([pickerRow(RESUMED_THREAD, "provider mismatch")]));
    readOnlyHarness.backend.resumeError = new RpcError(-32600, "model provider mismatch", {
      type: "modelProviderMismatch",
    });
    await slash(readOnlyHarness, "/resume");
    await key(readOnlyHarness, "\r");
    readOnlyHarness.backend.respond("thread/turns/list", page([historyTurn("t1", "PROVIDER RO CONTENT")]));
    await key(readOnlyHarness, "3");
    assert.match(screenText(readOnlyHarness.app), /PROVIDER RO CONTENT/);
    assert.match(screenText(readOnlyHarness.app), /只读模式 · 仅供浏览历史/);
    assert.equal(readOnlyHarness.backend.resumeCalls.length, 1, "read-only does not acquire the writer");
    await quit(readOnlyHarness);
  });
});

describe("session app: legacy threads", () => {
  it("surfaces a fork suggestion when legacy paging reports thread not loaded", async () => {
    const harness = await makeApp({ ...THREAD_INFO, historyMode: "legacy" });
    harness.backend.fail("thread/turns/list", new RpcError(-32600, `thread not loaded: ${RESUMED_THREAD}`));

    await slash(harness, `/resume ${RESUMED_THREAD}`);

    const screen = screenText(harness.app);
    assert.match(screen, /分叉/);
    assert.match(screen, /thread\/fork/);
    assert.equal(harness.backend.resumeCalls.length, 1);
    assert.equal(harness.backend.requests.length, 1, "one serial page attempt, no hang");

    await quit(harness);
  });
});

describe("session app: /new", () => {
  it("starts a fresh thread, clears the timeline and stays writable", async () => {
    const harness = await makeApp();
    harness.terminal.type("old session content");
    harness.terminal.pressEnter();
    await flush();
    harness.backend.emit({ type: "turn-started", threadId: INITIAL_THREAD, turnId: "turn-1" });
    harness.backend.emit({
      type: "item-started",
      threadId: INITIAL_THREAD,
      turnId: "turn-1",
      item: { kind: "user-message", id: "u-old", text: "old session content" },
    });
    harness.backend.emit({ type: "turn-completed", threadId: INITIAL_THREAD, turnId: "turn-1", status: "completed" });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /old session content/);

    await slash(harness, "/new");

    const screen = screenText(harness.app);
    assert.equal(harness.backend.startThreadCalls, 1);
    assert.equal(screen.includes("old session content"), false, "the old timeline is gone");
    assert.match(screen, /已新建会话/);
    assert.match(screen, new RegExp(`Thread ${NEW_THREAD.slice(0, 8)}`));

    harness.terminal.type("fresh start");
    harness.terminal.pressEnter();
    await flush();
    assert.equal(harness.backend.turns.at(-1)?.text, "fresh start");

    await quit(harness);
  });
});
describe("session app: one-click fork entries (A3)", () => {
  it("forks from the read-only banner entry", async () => {
    const harness = await makeApp();
    harness.backend.resumeError = new RpcError(-32600, "thread already has an active writer");
    harness.backend.respond("thread/turns/list", page([historyTurn("t1", "READONLY CONTENT")]));
    await slash(harness, `/resume ${RESUMED_THREAD}`);
    harness.terminal.type("2"); // read-only view
    await flush();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /只读模式 · 仅供浏览历史/);

    // The forked thread restores its (empty) page.
    harness.backend.respond("thread/turns/list", page([]));
    clickAt(harness, locate(harness.app, "[分叉为新会话继续]"));
    await flush();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.forkCalls.length, 1, "the banner entry calls thread/fork");
    assert.equal(harness.backend.forkCalls[0]?.threadId, RESUMED_THREAD);
    assert.doesNotMatch(screenText(harness.app), /只读模式 · 仅供浏览历史/, "the fork is a writable session");

    await quit(harness);
  });

  it("offers thread/fork when the legacy session cannot be paginated", async () => {
    const harness = await makeApp();
    harness.backend.resumeError = new RpcError(-32600, "thread not loaded");
    await slash(harness, `/resume ${RESUMED_THREAD}`);

    const text = screenText(harness.app);
    assert.match(text, /该旧格式会话无法直接分页/);
    assert.match(text, /\[分叉为新会话\]/, "the notice carries the one-click fork entry");

    harness.backend.respond("thread/turns/list", page([]));
    clickAt(harness, locate(harness.app, "[分叉为新会话]"));
    await flush();
    await flush();
    harness.app.renderNow();

    assert.equal(harness.backend.forkCalls.length, 1);
    assert.match(screenText(harness.app), /已分叉为新会话/);

    await quit(harness);
  });
});
