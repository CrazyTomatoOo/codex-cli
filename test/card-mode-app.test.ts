import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const CTRL_O = "\x0f";
const CTRL_C = "\x03";
const ESC = "\x1b";

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function settle(harness: Harness): Promise<void> {
  for (let round = 0; round < 4; round += 1) await flush();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let round = 0; round < 2; round += 1) await flush();
  harness.app.renderNow();
}

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const terminal = new MockTerminal(100, 40);
  const backend = new FakeBackend();
  const clock = new FakeClock();
  const app = createApp({
    terminal,
    backend,
    threadInfo: FAKE_THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/27-keybindings",
    packageVersion: "0.0.1",
    clock,
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit };
}

const rows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => rows(app).join("\n");

let counter = 0;
function mountCommandCard(harness: Harness, commandText: string, output = "done"): void {
  counter += 1;
  const threadId = FAKE_THREAD.threadId;
  const turnId = `turn-${String(counter)}`;
  const item = {
    kind: "command",
    id: `c${String(counter)}`,
    command: commandText,
    cwd: CWD,
    status: "completed",
    aggregatedOutput: output,
    exitCode: 0,
    durationMs: 1,
  };
  harness.backend.emit({ type: "turn-started", threadId, turnId });
  harness.backend.emit({ type: "item-started", threadId, turnId, item: item as never });
  harness.backend.emit({ type: "item-completed", threadId, turnId, item: item as never });
  harness.backend.emit({ type: "turn-completed", threadId, turnId, status: "completed" });
}

/** Row index of the selected card's header line (`▸ …`). */
const selectedRow = (app: App): number => rows(app).findIndex((line) => line.includes("▸ "));

describe("card selection mode", () => {
  it("Ctrl+O enters on the top mounted card, marks it and badges the footer", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    mountCommandCard(harness, "pwd");
    harness.app.renderNow();

    harness.terminal.feed(CTRL_O);
    await settle(harness);
    const text = screenText(harness.app);
    assert.match(text, /选卡中/);
    assert.equal((text.match(/▸ /g) ?? []).length, 1, "exactly one card is marked");
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ ls -la/);
  });

  it("j / down move to the next card and k / up move back", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    mountCommandCard(harness, "pwd");
    harness.terminal.feed(CTRL_O);
    await settle(harness);

    harness.terminal.feed("j");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ pwd/);
    harness.terminal.feed("k");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ ls -la/);

    harness.terminal.feed("\x1b[B");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ pwd/);
    harness.terminal.feed("\x1b[A");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ ls -la/);

    // `Tab` / `Shift+Tab` also move the selection (§2.1).
    harness.terminal.feed("\t");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ pwd/);
    harness.terminal.feed("\x1b[Z");
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ ls -la/);
  });

  it("Enter toggles expansion and writes the pin state", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.match(screenText(harness.app), /\$ ls -la[^\n]*展开/);

    harness.terminal.feed("\r");
    await settle(harness);
    assert.match(screenText(harness.app), /\$ ls -la[^\n]*收起/, "expanded");

    harness.terminal.feed(" ");
    await settle(harness);
    assert.match(screenText(harness.app), /\$ ls -la[^\n]*展开/, "collapsed again");
  });

  it("starts card mode on the card the user just clicked (J10)", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    mountCommandCard(harness, "pwd");
    harness.app.renderNow();

    const row = rows(harness.app).findIndex((line) => line.includes("$ pwd"));
    const column = (rows(harness.app)[row] ?? "").indexOf("$ pwd");
    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(row + 1)}M`);
    harness.terminal.feed(`\x1b[<0;${String(column + 1)};${String(row + 1)}m`);
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ pwd/, "the click marked that card");

    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ pwd/, "Ctrl+O continues from the clicked card");
  });

  it("f and Ctrl+G open the selected card's full view", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);

    harness.terminal.feed("f");
    await settle(harness);
    assert.match(screenText(harness.app), /全文 · \$ ls -la/);
    harness.terminal.feed(ESC);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /全文 · \$ ls -la/);
    assert.match(screenText(harness.app), /选卡中/, "still in card mode after the reader closes");

    harness.terminal.feed("\x07"); // Ctrl+G
    await settle(harness);
    assert.match(screenText(harness.app), /全文 · \$ ls -la/);
  });

  it("c copies the selected card's plain text", async () => {
    const osc52: string[] = [];
    const harness = await makeApp({
      clipboardWriter: { nativeClipboard: undefined, osc52: (sequence: string) => osc52.push(sequence) },
    });
    mountCommandCard(harness, "ls -la", "alpha\nbeta");
    harness.terminal.feed(CTRL_O);
    await settle(harness);

    harness.terminal.feed("c");
    await settle(harness);
    assert.match(screenText(harness.app), /已复制卡片内容/);
    assert.equal(osc52.length > 0, true, "the clipboard sequence was written");
  });

  it("o toasts when the card has no external subject", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    harness.terminal.feed("o");
    await settle(harness);
    assert.match(screenText(harness.app), /没有可外部打开的对象/);
  });

  it("r clears every pin", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    harness.terminal.feed("\r");
    await settle(harness);

    harness.terminal.feed("r");
    await settle(harness);
    assert.match(screenText(harness.app), /已清除 1 张卡片的固定状态/);
  });

  it("? opens the help panel with the card-mode group as current", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);

    harness.terminal.feed("?");
    await settle(harness);
    const text = screenText(harness.app);
    assert.match(text, /快捷键与命令/);
    assert.match(text, /卡片选择态[^\n]*当前/);

    harness.terminal.feed(ESC);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/);
    assert.match(screenText(harness.app), /选卡中/, "focus returns to the card, not the Editor");
  });

  it("Esc exits and returns the keyboard to the Editor without clearing the draft", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.type("draft");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.match(screenText(harness.app), /选卡中/);

    harness.terminal.feed(ESC);
    await settle(harness);
    const text = screenText(harness.app);
    assert.doesNotMatch(text, /选卡中/);
    assert.match(text, /draft/, "the draft survives");

    harness.terminal.type("more");
    await settle(harness);
    assert.match(screenText(harness.app), /draftmore/);
  });

  it("Ctrl+O toggles the mode back off", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.match(screenText(harness.app), /选卡中/);

    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /选卡中/);
    assert.doesNotMatch(screenText(harness.app), /▸ /);
  });

  it("swallows unlisted printable keys", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    harness.terminal.feed("z");
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /z/);
    assert.equal(harness.backend.turns.length, 0);
  });

  it("a click on the Editor leaves card mode", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);
    assert.match(screenText(harness.app), /选卡中/);

    // The Editor is the pair of rules above the two footer rows; click its text row.
    const screen = rows(harness.app);
    const separators = screen.flatMap((line, index) => (/^─+$/.test(line.trim()) ? [index] : []));
    const editorRow = (separators.at(-2) ?? 0) + 1;
    harness.terminal.feed(`\x1b[<0;4;${String(editorRow + 1)}M`);
    harness.terminal.feed(`\x1b[<0;4;${String(editorRow + 1)}m`);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /选卡中/);
  });
});

describe("Esc layer at app level", () => {
  it("clears a non-empty draft without interrupting the running Turn", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: FAKE_THREAD.threadId, turnId: "turn-1" });
    harness.app.renderNow();
    harness.terminal.type("hello");
    await settle(harness);

    harness.terminal.feed(ESC);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /hello/);
    assert.deepEqual(harness.backend.interrupted, []);
  });

  it("interrupts the running Turn when the draft is empty", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: FAKE_THREAD.threadId, turnId: "turn-1" });
    harness.app.renderNow();

    harness.terminal.feed(ESC);
    await settle(harness);
    assert.deepEqual(harness.backend.interrupted, ["turn-1"]);
  });
});

describe("Ctrl+C layer at app level", () => {
  it("interrupts a running Turn instead of quitting", async () => {
    const harness = await makeApp();
    harness.backend.emit({ type: "turn-started", threadId: FAKE_THREAD.threadId, turnId: "turn-1" });
    harness.app.renderNow();

    harness.terminal.feed(CTRL_C);
    await settle(harness);
    assert.deepEqual(harness.backend.interrupted, ["turn-1"]);
    assert.match(screenText(harness.app), /正在中断当前 Turn/);
  });

  it("arm then exit when idle: the first press toasts, the second within 2s quits", async () => {
    const harness = await makeApp();
    harness.terminal.feed(CTRL_C);
    await settle(harness);
    assert.match(screenText(harness.app), /再按一次 Ctrl\+C 退出/);

    harness.terminal.feed(CTRL_C);
    const exit = await harness.exit;
    assert.equal(exit.reason, "ctrl-c");
  });

  it("exits card mode before touching the idle exit", async () => {
    const harness = await makeApp();
    mountCommandCard(harness, "ls -la");
    harness.terminal.feed(CTRL_O);
    await settle(harness);

    harness.terminal.feed(CTRL_C);
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /选卡中/);
    assert.doesNotMatch(screenText(harness.app), /再按一次 Ctrl\+C 退出/, "the press only left card mode");

    harness.terminal.feed(CTRL_C);
    await settle(harness);
    assert.match(screenText(harness.app), /再按一次 Ctrl\+C 退出/);
  });
});
describe("card selection mode over restored history (H1)", () => {
  const RESUMED = "01c3d761-9004-7892-bd68-22997978cdaa";

  function restoredPage(): Record<string, unknown> {
    return {
      data: [
        {
          id: "turn-history",
          status: "completed",
          itemsView: "full",
          error: null,
          startedAt: 1,
          completedAt: 2,
          items: [
            {
              type: "commandExecution",
              id: "restored-cmd",
              command: "npm test",
              cwd: CWD,
              status: "completed",
              aggregatedOutput: "✓ all green",
              exitCode: 0,
              durationMs: 900,
            },
          ],
        },
      ],
      nextCursor: null,
      backwardsCursor: null,
    };
  }

  it("Ctrl+O, navigation and Enter reach cards mounted by HistoryTimeline", async () => {
    const harness = await makeApp();
    harness.backend.respond("thread/turns/list", restoredPage());

    harness.terminal.type(`/resume ${RESUMED}`);
    harness.terminal.pressEnter();
    await settle(harness);
    assert.match(screenText(harness.app), /Thread 01c3d761/, "the restored history is mounted");

    harness.terminal.feed(CTRL_O);
    await settle(harness);
    const text = screenText(harness.app);
    assert.match(text, /选卡中/, "card mode entered even though the cards live in the composite");
    assert.equal((text.match(/▸ /g) ?? []).length, 1, "exactly one restored card is marked");
    assert.match(rows(harness.app)[selectedRow(harness.app)] ?? "", /\$ npm test/);

    harness.terminal.feed("\r");
    await settle(harness);
    assert.match(screenText(harness.app), /收起/, "Enter expanded the restored card");
    assert.match(screenText(harness.app), /all green/, "the expanded body is composed on the next frame");

    harness.terminal.feed(ESC);
    await settle(harness);
    harness.terminal.type("/quit");
    harness.terminal.pressEnter();
    await harness.exit;
  });
});
