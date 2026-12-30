import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function settle(harness: Harness): Promise<void> {
  for (let round = 0; round < 4; round += 1) await flush();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let round = 0; round < 2; round += 1) await flush();
  harness.app.renderNow();
}

async function makeApp(
  overrides: Partial<CreateAppOptions> = {},
  screen: { columns?: number; rows?: number } = {},
): Promise<Harness> {
  const terminal = new MockTerminal(screen.columns ?? 100, screen.rows ?? 30);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: FAKE_THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/27-keybindings",
    packageVersion: "0.0.1",
    clock: new FakeClock(),
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, exit };
}

const screenText = (app: App): string => app.screenLines().map((line) => stripTerminalSequences(line)).join("\n");

async function command(harness: Harness, text: string): Promise<void> {
  harness.terminal.type(text);
  harness.terminal.pressEnter();
  await settle(harness);
}

let turnCounter = 0;
function mountCommandCard(harness: Harness, commandText: string, output: string): void {
  const threadId = FAKE_THREAD.threadId;
  turnCounter += 1;
  const turnId = `turn-${String(turnCounter)}`;
  const id = `card-${String(turnCounter)}`;
  const item = {
    kind: "command",
    id,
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

describe("slash submission and the unknown-command fallback", () => {
  it("neither sends nor clears an unknown command", async () => {
    const harness = await makeApp();
    await command(harness, "/nope");

    assert.equal(harness.backend.turns.length, 0, "nothing was sent to the model");
    assert.match(screenText(harness.app), /未知命令 \/nope（输入 \/help 查看命令）/);
    assert.match(screenText(harness.app), /\/nope/, "the original text is restored in the Editor");
  });

  it("sends a space-prefixed slash line to the model as plain text (escape hatch)", async () => {
    const harness = await makeApp();
    await command(harness, " /nope");
    assert.equal(harness.backend.turns.length, 1);
    assert.equal(harness.backend.turns[0]?.text, "/nope");
  });

  it("clears the Editor after a successful command", async () => {
    const harness = await makeApp();
    await command(harness, "/density compact");
    assert.match(screenText(harness.app), /密度:紧凑/);
    assert.doesNotMatch(screenText(harness.app), /\/density compact/);
  });
});

describe("completion menu Enter semantics", () => {
  it("confirms the candidate first and only runs it on the second Enter", async () => {
    const harness = await makeApp();
    harness.terminal.type("/he");
    await settle(harness);
    assert.match(screenText(harness.app), /→ help/, "the menu is open");

    harness.terminal.pressEnter();
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/, "first Enter only fills the candidate");
    assert.match(screenText(harness.app), /\/help/, "the candidate is in the Editor");
    assert.equal(harness.backend.turns.length, 0);

    harness.terminal.pressEnter();
    await settle(harness);
    assert.match(screenText(harness.app), /快捷键与命令/, "second Enter runs /help");
  });

  it("runs a fully typed command on the first Enter even with the menu open", async () => {
    const harness = await makeApp();
    harness.terminal.type("/quit");
    await settle(harness);
    harness.terminal.pressEnter();
    const exit = await harness.exit;
    assert.equal(exit.reason, "slash-quit");
  });

  it("still inserts a newline for a trailing backslash + Enter", async () => {
    const harness = await makeApp();
    harness.terminal.type("line\\");
    harness.terminal.pressEnter();
    await settle(harness);
    assert.equal(harness.backend.turns.length, 0);
    assert.match(screenText(harness.app), /line/, "the text is still in the Editor");
  });
});

describe("new slash commands", () => {
  it("/logs shows the absolute path and closes on Esc", async () => {
    const harness = await makeApp();
    await command(harness, "/logs");
    assert.match(screenText(harness.app), /╭─ 日志/);
    assert.match(screenText(harness.app), /\/tmp\/fake-codex\/app-server\.log/);

    harness.terminal.feed("\x1b");
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /╭─ 日志/);
  });

  it("/model <id> overrides the next turn and the footer without writing config", async () => {
    const harness = await makeApp();
    await command(harness, "/model gpt-6.3-mini");
    assert.match(screenText(harness.app), /gpt-6\.3-mini/);

    harness.terminal.type("hello");
    harness.terminal.pressEnter();
    await settle(harness);
    assert.equal(harness.backend.turns.length, 1);
    assert.equal(harness.backend.turns[0]?.model, "gpt-6.3-mini");
  });

  it("/model without an argument opens the model picker", async () => {
    const harness = await makeApp();
    harness.backend.respond("model/list", {
      data: [
        { id: "gpt-6.3-mini", model: "gpt-6.3-mini", displayName: "Mini", description: "fast", hidden: false },
      ],
      nextCursor: null,
    });
    await command(harness, "/model");
    assert.match(screenText(harness.app), /╭─ 选择模型/);
    assert.match(screenText(harness.app), /Mini/);

    harness.terminal.pressEnter();
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /╭─ 选择模型/);
    assert.match(screenText(harness.app), /gpt-6\.3-mini/, "the footer shows the chosen model");
  });

  it("/expand-all and /collapse-all pin every mounted normal card", async () => {
    // Tall enough for both 17-row cards: otherwise the timeline follows the end and the
    // first card scrolls out of the viewport.
    const harness = await makeApp({}, { rows: 60 });
    // 30 output lines: collapsed cards show a 15-line tail with the "omitted" marker, an
    // expanded card shows all of them. The flash banner covers the first header row, so the
    // assertions avoid header labels and use the body instead.
    const output = Array.from({ length: 30 }, (_, index) => `out ${String(index)}`).join("\n");
    mountCommandCard(harness, "ls -la", output);
    mountCommandCard(harness, "pwd", output);
    harness.app.renderNow();

    const omitted = (text: string): number => (text.match(/已省略上方 15 行/g) ?? []).length;
    assert.equal(omitted(screenText(harness.app)), 2, "both cards start collapsed");

    await command(harness, "/expand-all");
    assert.match(screenText(harness.app), /已展开 2 张卡片/);
    assert.equal(omitted(screenText(harness.app)), 0, "both cards are expanded");

    await command(harness, "/collapse-all");
    assert.match(screenText(harness.app), /已收起 2 张卡片/);
    assert.equal(omitted(screenText(harness.app)), 2, "both cards are collapsed again");
  });
});
