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