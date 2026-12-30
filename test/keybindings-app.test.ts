import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const F1 = "\x1bOP";
const F9 = "\x1b[20~";

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Lets async command work (config reads, backend requests) and the next frame settle. */
async function settle(harness: Harness): Promise<void> {
  for (let round = 0; round < 4; round += 1) await flush();
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let round = 0; round < 2; round += 1) await flush();
  harness.app.renderNow();
}

async function makeApp(overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const terminal = new MockTerminal(100, 30);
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

/** Polls the frame until `needle` appears; async actions (clipboard export) need this. */
async function waitForText(harness: Harness, needle: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!screenText(harness.app).includes(needle)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}`);
    harness.app.renderNow();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function quit(harness: Harness): Promise<void> {
  await command(harness, "/quit");
  await harness.exit;
}

/** Emits one completed command card so card-selection mode has something to select. */
function mountCommandCard(harness: Harness, commandText: string, output: string): void {
  const turnId = "turn-kb";
  const item = {
    kind: "command",
    id: "kb-card",
    command: commandText,
    cwd: CWD,
    status: "completed",
    aggregatedOutput: output,
    exitCode: 0,
    durationMs: 1,
  };
  harness.backend.emit({ type: "turn-started", threadId: FAKE_THREAD.threadId, turnId });
  harness.backend.emit({ type: "item-started", threadId: FAKE_THREAD.threadId, turnId, item: item as never });
  harness.backend.emit({ type: "item-completed", threadId: FAKE_THREAD.threadId, turnId, item: item as never });
  harness.backend.emit({ type: "turn-completed", threadId: FAKE_THREAD.threadId, turnId, status: "completed" });
}

describe("[keybindings] startup tolerance", () => {
  it("starts despite an unknown action id and surfaces one non-fatal toast", async () => {
    const harness = await makeApp({ keybindings: { "codex.nope": "f9" } });
    assert.match(screenText(harness.app), /快捷键配置有 1 处问题/);
    assert.match(screenText(harness.app), /\/logs/);
    // The TUI still runs: /quit works.
    await command(harness, "/quit");
    assert.equal((await harness.exit).reason, "slash-quit");
  });

  it("applies a valid custom key at startup (F9 opens help, F1 no longer does)", async () => {
    const harness = await makeApp({ keybindings: { "codex.help-open": "f9" } });
    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/);

    harness.terminal.feed(F9);
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /快捷键与命令/);
  });

  it("keeps an explicit [] disable effective", async () => {
    const harness = await makeApp({ keybindings: { "codex.help-open": [] } });
    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/);
  });
});

describe("help panel via /help and F1", () => {
  it("opens the same overlay from both entry points", async () => {
    const harness = await makeApp();
    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /快捷键与命令/);
    assert.match(screenText(harness.app), /\[\/ 命令\]/);

    // Esc closes and returns focus to the Editor.
    harness.terminal.feed("\x1b");
    await flush();
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/);

    await command(harness, "/help");
    assert.match(screenText(harness.app), /快捷键与命令/);
    // Close the panel before `quit` so the modal does not swallow the command line.
    harness.terminal.feed("\x1b");
    await settle(harness);
    await command(harness, "/quit");
    assert.equal((await harness.exit).reason, "slash-quit");
  });

  it("lists live keys from the manager", async () => {
    const harness = await makeApp({ keybindings: { "codex.density-cycle": "alt+d" } });
    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /alt\+d/);
  });
});

describe("/reload-keys", () => {
  let configHome = "";

  before(async () => {
    configHome = await mkdtemp(join(tmpdir(), "codex-tui-keys-"));
  });
  after(async () => {
    await rm(configHome, { recursive: true, force: true });
  });

  it("re-reads [keybindings] and makes the new key effective without a restart", async () => {
    await writeFile(join(configHome, "tui.toml"), '[keybindings]\n"codex.help-open" = "f9"\n', "utf8");
    const harness = await makeApp({ configHome });

    // Before the reload the default F1 still opens the panel.
    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.match(screenText(harness.app), /快捷键与命令/);
    harness.terminal.feed("\x1b");
    await settle(harness);
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/);

    await command(harness, "/reload-keys");
    assert.match(screenText(harness.app), /已重载快捷键配置/);
    assert.match(screenText(harness.app), /生效 1 项自定义/);

    harness.terminal.feed(F1);
    await flush();
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /快捷键与命令/, "the old key is gone");

    harness.terminal.feed(F9);
    await settle(harness);
    const panel = screenText(harness.app);
    assert.match(panel, /快捷键与命令/, "and the new key works");
    // The key column reads the manager live, so it already shows the reloaded binding.
    assert.match(panel, /快捷键速查[^\n]*f9/);

    harness.terminal.feed("\x1b");
    await settle(harness);
    await command(harness, "/quit");
    assert.equal((await harness.exit).reason, "slash-quit");
  });

  it("reports warning counts for a broken table", async () => {
    await writeFile(join(configHome, "tui.toml"), '[keybindings]\n"codex.nope" = "f9"\n', "utf8");
    const harness = await makeApp({ configHome });
    await command(harness, "/reload-keys");
    assert.match(screenText(harness.app), /警告 1 条/);
    await command(harness, "/quit");
    assert.equal((await harness.exit).reason, "slash-quit");
  });
});
describe("declared actions are dispatched when bound (D7)", () => {
  it("fires the command-only actions from their configured keys", async () => {
    const harness = await makeApp({
      keybindings: {
        "codex.search": "f6",
        "codex.search-full": "f7",
        "codex.prompt-prev": "alt+u",
        "codex.prompt-next": "alt+d",
        "codex.reconnect": "alt+r",
        "codex.reload-keys": "alt+k",
        "codex.export-clipboard": "alt+c",
        "codex.expand-collapsed-history": "alt+x",
      },
    });

    harness.terminal.feed("\x1b[17~"); // F6
    await settle(harness);
    assert.match(screenText(harness.app), /Find in transcript/, "codex.search opens the built-in search");
    harness.terminal.feed("\x1b");
    await settle(harness);

    harness.terminal.feed("\x1b[18~"); // F7
    await settle(harness);
    assert.match(screenText(harness.app), /全文搜索/, "codex.search-full opens the term input");
    harness.terminal.feed("\x1b");
    await settle(harness);

    harness.terminal.feed("\x1bu"); // alt+u
    await settle(harness);
    assert.match(screenText(harness.app), /已到第一条你的消息/, "codex.prompt-prev jumps backwards");

    harness.terminal.feed("\x1bd"); // alt+d
    await settle(harness);
    assert.match(screenText(harness.app), /已到最后一条你的消息/, "codex.prompt-next jumps forwards");

    harness.terminal.feed("\x1br"); // alt+r
    await settle(harness);
    assert.match(screenText(harness.app), /当前连接正常/, "codex.reconnect reaches the reconnect command");

    harness.terminal.feed("\x1bx"); // alt+x
    await settle(harness);
    assert.match(screenText(harness.app), /没有已收拢的历史/, "codex.expand-collapsed-history runs");

    harness.terminal.feed("\x1bc"); // alt+c
    await waitForText(harness, "已复制会话 Markdown");
    assert.match(screenText(harness.app), /已复制会话 Markdown/, "codex.export-clipboard exports to the clipboard");

    // Last: `/reload-keys` re-reads tui.toml, so the in-memory startup bindings are replaced
    // by the (empty) config's defaults — any action after this would need the file.
    harness.terminal.feed("\x1bk"); // alt+k
    await settle(harness);
    assert.match(screenText(harness.app), /已重载快捷键配置/, "codex.reload-keys reloads the config");

    await quit(harness);
  });

  it("fires codex.load-older-and-search from its configured key in the result overlay", async () => {
    const harness = await makeApp({ keybindings: { "codex.load-older-and-search": "alt+n" } });
    await command(harness, "/search-full anything");

    harness.terminal.feed("\x1bn"); // alt+n
    await settle(harness);
    assert.match(screenText(harness.app), /已检索至会话开头/, "the scoped action reached loadOlderAndSearch");

    harness.terminal.feed("\x1b"); // close the result overlay before quitting
    await settle(harness);
    await quit(harness);
  });

  it("exits card mode from a rebound codex.card-exit key", async () => {
    const harness = await makeApp({ keybindings: { "codex.card-exit": "alt+x" } });
    mountCommandCard(harness, "ls", "ok");

    harness.terminal.feed("\x0f"); // Ctrl+O
    await settle(harness);
    assert.match(screenText(harness.app), /选卡中/);

    harness.terminal.feed("\x1bx"); // the rebound exit key
    await settle(harness);
    assert.doesNotMatch(screenText(harness.app), /选卡中/, "the configured key left card mode");

    await quit(harness);
  });
});

describe("rebinding built-in Editor and alt-screen keys (D8)", () => {
  it("submits with the configured tui.input.submit key instead of Enter", async () => {
    const harness = await makeApp({ keybindings: { "tui.input.submit": "ctrl+s" } });

    harness.terminal.type("hello");
    harness.terminal.feed("\x13"); // Ctrl+S
    await settle(harness);
    assert.deepEqual(harness.backend.turns.map((turn) => turn.text), ["hello"], "Ctrl+S submitted the draft");

    harness.terminal.type("not sent");
    harness.terminal.pressEnter();
    await settle(harness);
    assert.deepEqual(harness.backend.turns.map((turn) => turn.text), ["hello"], "Enter no longer submits");
    // No `/quit` here: Enter (its submit key) is deliberately rebound away in this app.
  });

  it("opens the built-in search with the configured tui.altScreen.search key", async () => {
    const harness = await makeApp({ keybindings: { "tui.altScreen.search": "f7" } });

    harness.terminal.feed("\x1b[18~"); // F7
    await settle(harness);
    assert.match(screenText(harness.app), /Find in transcript/, "the rebind reaches the alt screen's own listener");

    harness.terminal.feed("\x1b");
    await settle(harness);
    await quit(harness);
  });
});
