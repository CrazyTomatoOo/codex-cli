import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { SEARCH_SCOPE_HINT } from "../src/ui/alt-search.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD_INFO = FAKE_THREAD;
const THREAD = FAKE_THREAD.threadId;
const SHIFT_ENTER = "\x1b[13;2u";
const ESC = "\x1b";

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
    threadInfo: THREAD_INFO,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/24-search-export",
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
const rawScreen = (app: App): string => app.screenLines().join("\n");

async function submit(harness: Harness, text: string): Promise<void> {
  harness.terminal.type(text);
  harness.terminal.pressEnter();
  await flush();
  await flush();
}

function startTurn(harness: Harness, turnId: string): void {
  harness.backend.emit({ type: "turn-started", threadId: THREAD, turnId });
}

function userMessage(harness: Harness, turnId: string, id: string, text: string): void {
  harness.backend.emit({
    type: "item-completed",
    threadId: THREAD,
    turnId,
    item: { kind: "user-message", id, text },
  });
}

function commandItem(
  harness: Harness,
  turnId: string,
  id: string,
  command: string,
  aggregatedOutput: string,
): void {
  harness.backend.emit({
    type: "item-completed",
    threadId: THREAD,
    turnId,
    item: {
      kind: "command",
      id,
      command,
      cwd: CWD,
      status: "completed",
      aggregatedOutput,
      exitCode: 0,
      durationMs: 5,
      raw: {
        type: "commandExecution",
        id,
        command,
        cwd: CWD,
        status: "completed",
        aggregatedOutput,
        exitCode: 0,
        durationMs: 5,
      },
    },
  });
}

function historyTurn(id: string, marker: string, output?: string): Record<string, unknown> {
  const items: Record<string, unknown>[] = [
    { type: "userMessage", id: `${id}-user`, clientId: null, content: [{ type: "text", text: marker, text_elements: [] }] },
  ];
  if (output !== undefined) {
    items.push({
      type: "commandExecution",
      id: `${id}-cmd`,
      command: "cat old.log",
      cwd: CWD,
      status: "completed",
      aggregatedOutput: output,
      exitCode: 0,
      durationMs: 1,
    });
  }
  return { id, status: "completed", itemsView: "full", items, error: null, startedAt: 1, completedAt: 2 };
}

const longOutput = (label: string, needles: string): string =>
  Array.from({ length: 120 }, (_, index) =>
    `${label} line ${String(index + 1)}${index === 2 && needles !== "" ? ` ${needles}` : ""}`,
  ).join("\n");

/** Row/column of the first occurrence of `needle` in the last frame (0-based). */
function locate(harness: Harness, needle: string): { row: number; column: number } | undefined {
  const rows = screenRows(harness.app);
  for (let row = 0; row < rows.length; row++) {
    const column = (rows[row] ?? "").indexOf(needle);
    if (column !== -1) return { row, column };
  }
  return undefined;
}

function clickAt(harness: Harness, column: number, row: number): void {
  const x = column + 1;
  const y = row + 1;
  harness.terminal.feed(`\x1b[<0;${x};${y}M`);
  harness.terminal.feed(`\x1b[<0;${x};${y}m`);
  harness.app.renderNow();
}

describe("built-in transcript search", () => {
  it("keeps ctrl+shift+f for the built-in search and ctrl+f for the Editor", () => {
    const manager = getKeybindings();
    assert.deepEqual(manager.getKeys("tui.altScreen.search"), ["ctrl+shift+f"], "the built-in search keeps its default key");
    assert.equal(manager.getKeys("tui.editor.cursorRight").includes("ctrl+f"), true);
    assert.deepEqual(manager.getKeys("tui.altScreen.previousPrompt"), ["ctrl+shift+up", "ctrl+up"]);
    assert.deepEqual(manager.getKeys("tui.altScreen.nextPrompt"), ["ctrl+shift+down", "ctrl+down"]);
  });

  it("opens from /search with the dim scope hint", async () => {
    const harness = await makeApp();
    await submit(harness, "/search");
    harness.app.renderNow();

    assert.match(screenText(harness.app), new RegExp(SEARCH_SCOPE_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(screenText(harness.app), /Find in transcript/);
  });

  it("pre-fills the query from /search <term> and closes on Escape", async () => {
    const harness = await makeApp();
    await submit(harness, "/search zzqq");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /zzqq/);
    assert.match(screenText(harness.app), /No matches/);

    harness.terminal.feed(ESC);
    harness.app.renderNow();
    assert.equal(screenText(harness.app).includes("zzqq"), false);
  });

  it("opens on the raw ctrl+shift+f key and highlights matches with the theme palette", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "please grep the needle marker");
    harness.backend.emit({
      type: "item-completed",
      threadId: THREAD,
      turnId: "turn-1",
      item: { kind: "agent-message", id: "a1", text: "the needle is in app.ts" },
    });
    await flush();
    harness.app.renderNow();

    // ctrl+shift+f through the Kitty CSI-u encoding.
    harness.terminal.feed("\x1b[102;6u");
    harness.app.renderNow();
    harness.terminal.type("needle");
    harness.app.renderNow();

    const raw = rawScreen(harness.app);
    assert.match(screenText(harness.app), new RegExp(SEARCH_SCOPE_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // Non-current match: theme cyan foreground + underline. Current match: accent background,
    // inverse video and bold (tokyo accent #7aa2f7).
    assert.match(raw, /\x1b\[4m\x1b\[38;2;42;195;222mneedle\x1b\[39m\x1b\[24m/);
    assert.match(raw, /\x1b\[1m\x1b\[48;2;122;162;247m\x1b\[7mneedle\x1b\[27m\x1b\[49m\x1b\[22m/);
  });
});

describe("/prompt-prev and /prompt-next", () => {
  async function threePrompts(): Promise<Harness> {
    const harness = await makeApp();
    const messages = ["第一条消息", "第二条消息", "第三条消息"];
    for (const [index, text] of messages.entries()) {
      const turnId = `turn-${String(index)}`;
      startTurn(harness, turnId);
      userMessage(harness, turnId, `u${String(index)}`, text);
      // Enough cards per turn that the newest prompt sits above the initial viewport.
      for (const part of [0, 1, 2]) {
        commandItem(
          harness,
          turnId,
          `c${String(index)}-${String(part)}`,
          `run ${String(index)}.${String(part)}`,
          longOutput(`out${String(index)}.${String(part)}`, ""),
        );
      }
      harness.backend.emit({ type: "turn-completed", threadId: THREAD, turnId, status: "completed" });
    }
    await flush();
    harness.app.renderNow();
    return harness;
  }

  it("jumps between your messages through the OSC 133 markers", async () => {
    const harness = await threePrompts();
    const rows = screenRows(harness.app);
    assert.equal(rows[0]?.startsWith("▎"), false, "the initial view sits at the bottom of a long transcript");

    await submit(harness, "/prompt-prev");
    assert.ok(screenRows(harness.app)[0]?.startsWith("▎"), "the previous prompt is scrolled to the top");
    assert.match(screenRows(harness.app)[1] ?? "", /第三条消息/);

    await submit(harness, "/prompt-prev");
    assert.match(screenRows(harness.app)[1] ?? "", /第二条消息/);

    await submit(harness, "/prompt-next");
    assert.match(screenRows(harness.app)[1] ?? "", /第三条消息/);
  });
});

describe("/search-full", () => {
  it("expands the folded card that holds the match and pins it open", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "run the log command");
    commandItem(harness, "turn-1", "c1", "cat log.txt", longOutput("log", "needle-deep"));
    await flush();
    harness.app.renderNow();
    // The folded tail never contains the deep match, so only full-card search can find it.
    assert.equal(screenText(harness.app).includes("needle-deep"), false);

    await submit(harness, "/search-full needle-deep");
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /第 1\/1 处/);
    assert.match(text, /（\$ cat log\.txt）/);
    assert.match(text, /收起/, "the hit card is pinned open");
  });

  it("scrolls the hit into view when the card is far above the viewport", async () => {
    const harness = await makeApp();
    // Three turns of output; the hit lives in the first one, which starts off-screen.
    for (const [index, id] of ["turn-1", "turn-2", "turn-3"].entries()) {
      startTurn(harness, id);
      userMessage(harness, id, `u${String(index)}`, `step ${String(index + 1)}`);
      commandItem(harness, id, `c${String(index)}`, `run-step-${String(index + 1)}`, longOutput(`step${String(index + 1)}`, index === 0 ? "needle-deep" : ""));
      harness.backend.emit({ type: "turn-completed", threadId: THREAD, turnId: id, status: "completed" });
    }
    await flush();
    harness.app.renderNow();
    assert.equal(screenRows(harness.app).some((row) => row.includes("run-step-1")), false);

    await submit(harness, "/search-full needle-deep");
    harness.app.renderNow();
    assert.equal(screenRows(harness.app).some((row) => row.includes("run-step-1")), true, "the hit card scrolled into view");
    assert.match(screenText(harness.app), /第 1\/1 处/);
  });

  it("opens the matching diff file section, not just the card (A5)", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "change two files");
    harness.backend.emit({
      type: "item-completed",
      threadId: THREAD,
      turnId: "turn-1",
      item: {
        kind: "file-change",
        id: "f1",
        status: "completed",
        changes: [
          { path: "src/a.ts", kind: "update", movePath: null, diff: "@@ -1,2 +1,2 @@\n-const NEEDLE = 1;\n+const NEEDLE = 2;\n" },
          { path: "src/b.ts", kind: "update", movePath: null, diff: "@@ -1,2 +1,2 @@\n-const other = 1;\n+const other = 2;\n" },
        ],
        raw: {
          type: "fileChange",
          id: "f1",
          status: "completed",
          changes: [
            { path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n-const NEEDLE = 1;\n+const NEEDLE = 2;\n" },
            { path: "src/b.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,2 +1,2 @@\n-const other = 1;\n+const other = 2;\n" },
          ],
        },
      },
    });
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /NEEDLE/, "the section is expanded by default");

    // The reader pins the section closed with a click on its header.
    const header = locate(harness, "src/a.ts");
    assert.ok(header);
    clickAt(harness, header.column, header.row);
    assert.doesNotMatch(screenText(harness.app), /NEEDLE/, "the pinned-closed section hides its diff");
    assert.match(screenText(harness.app), /other = 1/, "the other section is untouched");

    await submit(harness, "/search-full NEEDLE");
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /第 1\/1 处/);
    assert.match(text, /NEEDLE/, "a matching section is pinned open before the scroll");
    assert.match(text, /src\/a\.ts[^\n]*▾/, "the section header shows the expanded marker");
    assert.match(text, /other = 1/, "the unrelated section keeps its own state");

  });

  it("opens a keyword input overlay when used without a term", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    commandItem(harness, "turn-1", "c1", "cat log.txt", longOutput("log", "needle-deep"));
    await flush();

    await submit(harness, "/search-full");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /全文搜索/);
    assert.match(screenText(harness.app), /Enter 搜索 · Esc 关闭/);

    harness.terminal.type("needle-deep");
    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /第 1\/1 处/);
  });

  it("consumes Enter/Shift+Enter only while the result overlay is focused", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    commandItem(harness, "turn-1", "c1", "cat a.txt", longOutput("a", "needle-one"));
    commandItem(harness, "turn-1", "c2", "cat b.txt", longOutput("b", "needle-two"));
    await flush();

    await submit(harness, "/search-full needle");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /第 1\/2 处/);
    assert.equal(harness.backend.turns.length, 0);

    harness.terminal.pressEnter();
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /第 2\/2 处/);
    assert.equal(harness.backend.turns.length, 0, "Enter did not reach the Editor");

    harness.terminal.feed(SHIFT_ENTER);
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /第 1\/2 处/);

    // Escape leaves navigation mode; the Editor works again.
    harness.terminal.feed(ESC);
    harness.app.renderNow();
    assert.equal(screenText(harness.app).includes("第 1/2 处"), false);
    harness.backend.emit({ type: "turn-completed", threadId: THREAD, turnId: "turn-1", status: "completed" });
    await flush();
    harness.terminal.type("hello there");
    harness.terminal.pressEnter();
    await flush();
    assert.equal(harness.backend.turns.length, 1);
    assert.equal(harness.backend.turns[0]?.text, "hello there");
  });

  it("offers the explicit 10-turn expansion and searches the new page first", async () => {
    const harness = await makeApp();
    const RESUMED = "01c3d761-9004-7892-bd68-22997978cdaa";
    // Tall mounted page: the viewport sits far below the top, so no automatic prefetch fires.
    const mounted = Array.from({ length: 5 }, (_, index) =>
      historyTurn(`turn-${String(10 + index)}`, `已加载 ${String(index)}`, longOutput(`loaded${String(index)}`, "")),
    );
    harness.backend.respond("thread/turns/list", { data: [...mounted].reverse(), nextCursor: "cursor-1", backwardsCursor: null });
    await submit(harness, `/resume ${RESUMED}`);

    await submit(harness, "/search-full needle-old");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /已搜索当前加载的 5 轮，未找到匹配/);
    const button = locate(harness, "[向更早多拉 10 轮继续搜]");
    assert.ok(button, "the expansion action is offered");

    // One older page of 10 turns; the deep match lives in a folded command output.
    const older = Array.from({ length: 10 }, (_, index) =>
      index === 9
        ? historyTurn("turn-old", "older turn", longOutput("old", "needle-old"))
        : historyTurn(`turn-old-${String(index)}`, `更早 ${String(index)}`, longOutput(`older${String(index)}`, "")),
    );
    harness.backend.respond("thread/turns/list", { data: [...older].reverse(), nextCursor: null, backwardsCursor: null });

    clickAt(harness, button.column, button.row);
    await flush();
    await flush();
    harness.app.renderNow();

    const request = harness.backend.requests.at(-1);
    assert.deepEqual(request, {
      method: "thread/turns/list",
      params: { threadId: RESUMED, cursor: "cursor-1", limit: 10, sortDirection: "desc", itemsView: "full" },
    });
    assert.equal(harness.backend.requests.filter((entry) => entry.method === "thread/turns/list").length, 2);
    assert.match(screenText(harness.app), /第 1\/1 处/, "the hit in the new page is selected");
    assert.equal(screenText(harness.app).includes("已到会话开头"), false);
  });

  it("keeps the expansion hint while older pages remain, and reports the end of the conversation", async () => {
    const harness = await makeApp();
    const mounted = Array.from({ length: 5 }, (_, index) =>
      historyTurn(`turn-${String(index)}`, `已加载 ${String(index)}`, longOutput(`loaded${String(index)}`, "")),
    );
    harness.backend.respond("thread/turns/list", { data: [...mounted].reverse(), nextCursor: "cursor-1", backwardsCursor: null });
    await submit(harness, `/resume 01c3d761-9004-7892-bd68-22997978cdaa`);

    await submit(harness, "/search-full needle-old");
    const first = locate(harness, "[向更早多拉 10 轮继续搜]");
    assert.ok(first);
    const page1 = Array.from({ length: 10 }, (_, index) =>
      historyTurn(`turn-a${String(index)}`, `更早 ${String(index)}`, longOutput(`a${String(index)}`, "")),
    );
    // Still one more page behind this one.
    harness.backend.respond("thread/turns/list", { data: [...page1].reverse(), nextCursor: "cursor-2", backwardsCursor: null });
    clickAt(harness, first.column, first.row);
    await flush();
    await flush();
    harness.app.renderNow();

    const overlayRow = screenRows(harness.app).find((row) => row.includes('全文搜索 "needle-old"'));
    assert.match(overlayRow ?? "", /已向上检索至 15 轮，仍未找到匹配/);
    const second = locate(harness, "[向更早多拉 10 轮继续搜]");
    assert.ok(second, "the expansion action stays available while older pages remain");

    harness.backend.respond("thread/turns/list", { data: [], nextCursor: null, backwardsCursor: null });
    clickAt(harness, second.column, second.row);
    await flush();
    await flush();
    harness.app.renderNow();
    const exhaustedRow = screenRows(harness.app).find((row) => row.includes('全文搜索 "needle-old"'));
    assert.match(exhaustedRow ?? "", /已检索至会话开头（共 15 轮），未找到匹配/);
  });

  it("says it reached the start of the conversation when the cursor is already null", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "nothing rare here");
    await flush();
    await submit(harness, "/search-full absent-term");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /已检索至会话开头（共 1 轮），未找到匹配/);
  });

  it("keeps the global Enter untouched before any search is open", async () => {
    const harness = await makeApp();
    harness.terminal.type("plain message");
    harness.terminal.pressEnter();
    await flush();
    assert.equal(harness.backend.turns.length, 1);
    assert.equal(harness.backend.turns[0]?.text, "plain message");
  });
});