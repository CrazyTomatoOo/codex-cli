import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { ClipboardDeps } from "../src/clipboard.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { RpcError } from "../src/protocol/rpc-client.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD_INFO = FAKE_THREAD;
const THREAD = FAKE_THREAD.threadId;
const RESUMED = "01c3d761-9004-7892-bd68-22997978cdaa";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class ClipboardSpy {
  readonly piTui: string[] = [];
  readonly osc52: string[] = [];
  readonly native: { command: string; text: string }[] = [];
  nativeAvailable = false;

  readonly deps: ClipboardDeps;

  constructor() {
    this.deps = {
      platform: "darwin",
      nativeClipboard: {
        setText: (text: string) => {
          this.piTui.push(text);
          return Promise.resolve();
        },
      },
      osc52: (sequence: string) => {
        this.osc52.push(sequence);
      },
      runNative: (command: string, _args: readonly string[], text: string) => {
        this.native.push({ command, text });
        return Promise.resolve(this.nativeAvailable);
      },
    };
  }
}

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly clipboard: ClipboardSpy;
  readonly exit: Promise<AppExit>;
  readonly cwd: string;
}

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codex-tui-export-app-"));
  roots.push(root);
  return root;
}

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function makeApp(cwd: string, overrides: Partial<CreateAppOptions> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(100, 30);
  const backend = new FakeBackend();
  const clipboard = new ClipboardSpy();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD_INFO,
    cwd,
    homeDir: "/Users/tester",
    gitBranch: "ticket/24-search-export",
    packageVersion: "0.0.1",
    clock,
    clipboardWriter: clipboard.deps,
    codexVersion: "0.180.0",
    ...overrides,
  });
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, clipboard, exit, cwd };
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function submit(harness: Harness, text: string): Promise<void> {
  harness.terminal.type(text);
  harness.terminal.pressEnter();
  await settle(harness);
}

/** Lets async work (history pages, Markdown assembly, file writes) finish and renders again. */
async function settle(harness: Harness, times = 8): Promise<void> {
  for (let index = 0; index < times; index++) await flush();
  harness.app.renderNow();
}

/** Polls a real-async outcome (fs writes, clipboard) without a fixed flush budget. */
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await predicate()) {
        return;
      }
    } catch {
      // The outcome is not observable yet (missing file, pending write); keep waiting.
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for the export outcome");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Renders the current frame and returns its text (notices appear after async writes). */
function renderNowText(harness: Harness): string {
  harness.app.renderNow();
  return screenText(harness.app);
}

function startTurn(harness: Harness, turnId: string): void {
  harness.backend.emit({ type: "turn-started", threadId: THREAD, turnId });
}

function userMessage(harness: Harness, turnId: string, id: string, text: string, images?: readonly string[]): void {
  harness.backend.emit({
    type: "item-completed",
    threadId: THREAD,
    turnId,
    item: { kind: "user-message", id, text, ...(images === undefined ? {} : { images }) },
  });
}

function agentMessage(harness: Harness, turnId: string, id: string, text: string): void {
  harness.backend.emit({
    type: "item-completed",
    threadId: THREAD,
    turnId,
    item: { kind: "agent-message", id, text },
  });
}

function commandItem(harness: Harness, turnId: string, id: string, command: string, output: string): void {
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
      aggregatedOutput: output,
      exitCode: 0,
      durationMs: 9,
      raw: { type: "commandExecution", id, command, status: "completed", aggregatedOutput: output, exitCode: 0, durationMs: 9 },
    },
  });
}

function completeTurn(harness: Harness, turnId: string): void {
  harness.backend.emit({ type: "turn-completed", threadId: THREAD, turnId, status: "completed" });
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

function page(turns: Record<string, unknown>[], nextCursor: string | null = null): Record<string, unknown> {
  return { data: turns, nextCursor, backwardsCursor: null };
}

/** A mounted page tall enough that the viewport is far from the top (no auto prefetch). */
function tallMountedPage(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) =>
    historyTurn(`turn-${String(index)}`, `已加载 ${String(index)}`, Array.from({ length: 60 }, (_, line) => `loaded ${String(index)} ${String(line)}`).join("\n")),
  );
}

/** Row/column of the first occurrence of `needle` in the current frame (0-based). */
function locateInFrame(harness: Harness, needle: string): { row: number; column: number } | undefined {
  const rows = screenRows(harness.app);
  for (let row = 0; row < rows.length; row++) {
    const line = rows[row] ?? "";
    const index = line.indexOf(needle);
    // Mouse x is a display column: CJK glyphs before the needle occupy two cells each.
    if (index !== -1) return { row, column: visibleWidth(line.slice(0, index)) };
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

async function exportedFiles(cwd: string): Promise<string[]> {
  return (await readdir(cwd)).filter((name) => name.endsWith(".md"));
}

describe("/export", () => {
  it("writes the default timestamped file into cwd with a clean archive and an OSC 8 link", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "请把 **README** 补上安装说明");
    commandItem(harness, "turn-1", "c1", "npm test", "test line 1\ntest line 2");
    agentMessage(harness, "turn-1", "a1", "已补好。\n");
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export");

    harness.app.renderNow();
    const files = await exportedFiles(root);
    assert.equal(files.length, 1);
    assert.match(files[0] ?? "", /^codex-session-\d{8}-\d{6}-01a2c761\.md$/);

    const markdown = await readFile(join(root, files[0] ?? ""), "utf8");
    assert.match(markdown, /^# Codex 会话记录\n/);
    assert.match(markdown, /请把 \*\*README\*\* 补上安装说明/);
    assert.match(markdown, /已补好。/);
    assert.match(markdown, /test line 2/);
    assert.match(markdown, /git branch：`ticket\/24-search-export`/);
    assert.match(markdown, /codex 版本：0\.180\.0/);
    assert.equal(markdown.includes("\x1b["), false);

    const screen = renderNowText(harness);
    assert.match(screen, /已导出 Markdown：/);
    assert.match(harness.app.screenLines().join("\n"), /\]8;;file:\/\//);
    // The clickable link is written as OSC 8 pointing at the absolute path.
    assert.match(harness.app.screenLines().join("\n"), /\]8;;file:\/\/\//);
  });

  it("resolves a relative path, creates parents and honours --compact", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "compact me");
    commandItem(harness, "turn-1", "c1", "npm test", "a full command output line");
    agentMessage(harness, "turn-1", "a1", "short answer");
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export out/session.md --compact");

    const target = join(root, "out", "session.md");
    await waitFor(() => existsSync(target));
    const markdown = await readFile(target, "utf8");
    assert.match(markdown, /compact me/);
    assert.match(markdown, /short answer/);
    assert.equal(markdown.includes("a full command output line"), false, "compact omits command output");
  });

  it("refuses to overwrite without --force and keeps the command editable", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    const target = join(root, "exist.md");
    await writeFile(target, "original", "utf8");
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "body");
    await flush();

    await submit(harness, "/export exist.md");
    await waitFor(() => renderNowText(harness).includes("文件已存在："));
    assert.equal(await readFile(target, "utf8"), "original");
    const refusal = renderNowText(harness);
    assert.match(refusal, /文件已存在：/);
    assert.match(refusal, /exist\.md/);
    assert.match(refusal, /可加 --force 覆盖/);
    assert.match(refusal, /\/export exist\.md/, "the refused command stays in the editor");

    // The refused command was restored into the Editor; clear it before retrying.
    harness.terminal.feed("\x1b");
    await settle(harness, 2);
    await submit(harness, "/export exist.md --force");
    await waitFor(async () => (await readFile(target, "utf8")).includes("# Codex 会话记录"));
  });

  it("copies local attachments into <name>-assets with --images", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    const image = join(root, "shot.png");
    await writeFile(image, "png-bytes", "utf8");

    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "看图", [image]);
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export shot.md --images");

    await waitFor(() => existsSync(join(root, "shot.md")));
    const markdown = await readFile(join(root, "shot.md"), "utf8");
    assert.match(markdown, /shot-assets\/shot\.png/);
    assert.equal(markdown.includes(image), false, "the copied path is relative");
    await waitFor(() => existsSync(join(root, "shot-assets", "shot.png")));
    assert.equal(await readFile(join(root, "shot-assets", "shot.png"), "utf8"), "png-bytes");
  });
});

describe("/export pre-loads the remaining history", () => {
  it("pages the rest of the data layer with limit 20 without mounting it", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    const mounted = tallMountedPage(6);
    harness.backend.respond("thread/turns/list", page([...mounted].reverse(), "cursor-1"));
    await submit(harness, `/resume ${RESUMED}`);

    harness.app.renderNow();
    const visibleBefore = screenText(harness.app);
    assert.equal(visibleBefore.includes("下面这行只存在于导出"), false);
    harness.backend.respond(
      "thread/turns/list",
      page([historyTurn("turn-older", "OLDER-TURN")].reverse(), null),
    );

    await submit(harness, "/export");
    await waitFor(async () => (await exportedFiles(root)).length > 0);

    const request = harness.backend.requests.at(-1);
    assert.deepEqual(request, {
      method: "thread/turns/list",
      params: { threadId: RESUMED, cursor: "cursor-1", limit: 20, sortDirection: "desc", itemsView: "full" },
    });
    harness.app.renderNow();
    const files = await exportedFiles(root);
    const markdown = await readFile(join(root, files[0] ?? ""), "utf8");
    assert.match(markdown, /已加载 0/);
    assert.match(markdown, /OLDER-TURN/);
    assert.match(markdown, /OLDER-TURN/, "the export contains the turns that were never mounted");

    const visibleAfter = renderNowText(harness);
    assert.equal(visibleAfter.includes("OLDER-TURN"), false, "the visible timeline stayed unchanged");
    // The mounted page is still mounted, with the same turns it had before the export.
    assert.match(visibleAfter, /已加载 5/);
    const countLoaded = (text: string): number => (text.match(/▎ 已加载 \d+/gu) ?? []).length;
    assert.ok(countLoaded(visibleBefore) > 0);
    assert.equal(countLoaded(visibleAfter), countLoaded(visibleBefore));
  });

  it("offers retry / partial-with-warning / cancel and never writes on cancel", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.backend.respond("thread/turns/list", page(tallMountedPage(6).reverse(), "cursor-1"));
    await submit(harness, `/resume ${RESUMED}`);
    harness.backend.fail("thread/turns/list", new Error("socket hang up"));

    await submit(harness, "/export");
    await waitFor(() => renderNowText(harness).includes("历史未拉全"));
    const screen = renderNowText(harness);
    assert.match(screen, /\[r\] 重试拉取/);
    assert.match(screen, /\[p\] 仍导出已加载的 6 轮（文件内标注不完整）/);
    assert.match(screen, /\[c\] 取消/);
    assert.match(screen, /socket hang up/);

    harness.terminal.feed("c");
    await settle(harness);
    assert.deepEqual(await exportedFiles(root), []);
    assert.match(screenText(harness.app), /已取消导出/);
  });

  it("writes a partial archive with a prominent incomplete warning", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.backend.respond("thread/turns/list", page(tallMountedPage(6).reverse(), "cursor-1"));
    await submit(harness, `/resume ${RESUMED}`);
    harness.backend.fail("thread/turns/list", new Error("timeout"));

    await submit(harness, "/export");
    harness.terminal.feed("p");
    await settle(harness);

    harness.app.renderNow();
    const files = await exportedFiles(root);
    assert.equal(files.length, 1);
    const markdown = await readFile(join(root, files[0] ?? ""), "utf8");
    assert.match(markdown, /^# Codex 会话记录\n\n> 注意：本导出仅包含最近已加载的 6 轮（更早历史拉取失败未完成）/);
    assert.match(markdown, /已加载 0/);
  });

  it("retries the remaining pages on r", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.backend.respond("thread/turns/list", page(tallMountedPage(6).reverse(), "cursor-1"));
    await submit(harness, `/resume ${RESUMED}`);
    harness.backend.fail("thread/turns/list", new Error("temporary"));
    await submit(harness, "/export");

    harness.backend.respond("thread/turns/list", page([historyTurn("turn-retried", "RETRIED-TURN")].reverse(), null));
    harness.terminal.feed("r");
    await settle(harness);

    harness.app.renderNow();
    const files = await exportedFiles(root);
    assert.equal(files.length, 1);
    const markdown = await readFile(join(root, files[0] ?? ""), "utf8");
    assert.match(markdown, /RETRIED-TURN/);
    assert.equal(markdown.includes("注意：本导出仅包含"), false, "a retried complete load has no warning");
  });

  it("exports a read-only session", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.backend.resumeError = new RpcError(-32600, `already has an active writer: ${RESUMED}`);
    harness.backend.respond("thread/turns/list", page([historyTurn("turn-readonly", "READONLY CONTENT"), ...tallMountedPage(5)].reverse(), null));
    await submit(harness, `/resume ${RESUMED}`);
    await waitFor(() => renderNowText(harness).includes("只读查看历史"));
    harness.terminal.feed("2");
    await waitFor(() => renderNowText(harness).includes("只读模式"));
    await submit(harness, "/export");
    await waitFor(async () => (await exportedFiles(root)).length > 0);

    harness.app.renderNow();
    const files = await exportedFiles(root);
    assert.equal(files.length, 1);
    assert.match(await readFile(join(root, files[0] ?? ""), "utf8"), /READONLY CONTENT/);
  });
});

describe("shared clipboard path", () => {
  it("copies full-view text through writeClipboardText", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    startTurn(harness, "turn-1");
    commandItem(harness, "turn-1", "c1", "npm run demo", "line one\nline two");
    completeTurn(harness, "turn-1");
    await settle(harness);

    const target = locateInFrame(harness, "全文");
    assert.ok(target, "the command card offers the full-view action");
    clickAt(harness, target.column, target.row);
    await settle(harness, 4);
    assert.match(screenText(harness.app), /全文 · \$ npm run demo/);

    harness.terminal.feed("c");
    await waitFor(() => harness.clipboard.piTui.length === 1);
    assert.match(harness.clipboard.piTui[0] ?? "", /npm run demo/);
    assert.match(harness.clipboard.piTui[0] ?? "", /line two/);
    await waitFor(() => renderNowText(harness).includes("已复制"));
  });
});

describe("/export-clipboard", () => {
  it("copies the full archive through the pi-tui clipboard and reports the size", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "clipboard me");
    agentMessage(harness, "turn-1", "a1", "with an answer");
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export-clipboard");
    await waitFor(() => harness.clipboard.piTui.length === 1);

    assert.equal(harness.clipboard.piTui.length, 1);
    const markdown = harness.clipboard.piTui[0] ?? "";
    assert.match(markdown, /# Codex 会话记录/);
    assert.match(markdown, /clipboard me/);
    assert.match(markdown, /with an answer/);
    assert.match(screenText(harness.app), /已复制会话 Markdown 到剪贴板（\d+\.\d KB）/);
    assert.deepEqual(await exportedFiles(root), [], "no file and no assets directory are created");
  });

  it("accepts the /copy-session alias", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "alias path");
    await flush();

    await submit(harness, "/copy-session");
    await waitFor(() => harness.clipboard.piTui.length === 1);
    assert.equal(harness.clipboard.piTui.length, 1);
    assert.match(harness.clipboard.piTui[0] ?? "", /alias path/);
  });

  it("routes text over 32 KB through the native clipboard pipe", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.clipboard.nativeAvailable = true;
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "big");
    agentMessage(harness, "turn-1", "a1", "汉".repeat(20_000));
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export-clipboard");
    await waitFor(() => harness.clipboard.native.length === 1);

    assert.equal(harness.clipboard.native.length, 1);
    assert.equal(harness.clipboard.native[0]?.command, "/usr/bin/pbcopy");
    assert.ok(Buffer.byteLength(harness.clipboard.native[0]?.text ?? "", "utf8") > 32 * 1024);
    assert.deepEqual(harness.clipboard.osc52, []);
    assert.match(screenText(harness.app), /已复制会话 Markdown 到剪贴板（\d+\.\d KB）/);
  });

  it("falls back to OSC 52 with a size warning when no native tool exists", async () => {
    const root = await tempRoot();
    const harness = await makeApp(root);
    harness.clipboard.nativeAvailable = false;
    startTurn(harness, "turn-1");
    userMessage(harness, "turn-1", "u1", "big");
    agentMessage(harness, "turn-1", "a1", "汉".repeat(20_000));
    completeTurn(harness, "turn-1");
    await flush();

    await submit(harness, "/export-clipboard");
    await waitFor(() => harness.clipboard.osc52.length === 1);

    assert.equal(harness.clipboard.osc52.length, 1);
    assert.match(harness.clipboard.osc52[0] ?? "", /^\x1b\]52;c;/);
    assert.match(screenText(harness.app), /内容较大/);
    assert.match(screenText(harness.app), /\/export/);
  });
});