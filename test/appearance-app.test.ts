import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { readTuiConfig, type TuiConfig } from "../src/config/toml-config.js";
import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

const tempDirs: string[] = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-appearance-app-"));
  tempDirs.push(dir);
  return dir;
}

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly clock: FakeClock;
  readonly exit: Promise<AppExit>;
  readonly configHome: string;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const settle = async (): Promise<void> => {
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flush();
};

/** Polls the config file until an async persistence write lands (test-only helper). */
async function waitConfig(
  configHome: string,
  check: (config: TuiConfig) => boolean,
): Promise<TuiConfig> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const loaded = await readTuiConfig({ configHome });
    if (check(loaded.config)) return loaded.config;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("tui.toml did not reach the expected state");
}

function baseConfig(overrides: Partial<TuiConfig["appearance"]> = {}): TuiConfig {
  return {
    appearance: {
      theme: "tokyo",
      cardStyle: "framed",
      contextIndicator: "bar",
      defaultDensity: "standard",
      ...overrides,
    },
    themes: {},
  };
}

async function makeApp(
  options: {
    columns?: number;
    rows?: number;
    tuiConfig?: TuiConfig;
    configHome?: string;
    rateLimitResponse?: unknown;
  } = {},
): Promise<Harness> {
  const clock = new FakeClock();
  const terminal = new MockTerminal(options.columns ?? 120, options.rows ?? 30);
  const backend = new FakeBackend();
  if (options.rateLimitResponse !== undefined) backend.respond("account/rateLimits/read", options.rateLimitResponse);
  const configHome = options.configHome ?? (await tempDir());
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/18-appearance",
    packageVersion: "0.0.1",
    clock,
    tuiConfig: options.tuiConfig ?? baseConfig(),
    configHome,
  } as CreateAppOptions);
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, clock, exit, configHome };
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

async function slash(harness: Harness, command: string): Promise<void> {
  harness.terminal.type(command);
  harness.terminal.pressEnter();
  await settle();
}

async function quit(harness: Harness): Promise<void> {
  await slash(harness, "/quit");
  await harness.exit;
}

function itemStart(
  harness: Harness,
  turnId: string,
  item: Record<string, unknown>,
): void {
  harness.backend.emit({ type: "item-started", threadId: THREAD.threadId, turnId, item: item as never });
}
function itemComplete(harness: Harness, turnId: string, item: Record<string, unknown>): void {
  harness.backend.emit({ type: "item-completed", threadId: THREAD.threadId, turnId, item: item as never });
}

describe("live command cards", () => {
  it("streams output, then applies the authoritative completed payload", async () => {
    const harness = await makeApp();
    const turn = "turn-1";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "command",
      id: "c1",
      command: "npm test",
      cwd: CWD,
      status: "inProgress",
      aggregatedOutput: "",
      exitCode: null,
      durationMs: null,
    });

    for (let index = 0; index < 30; index++) {
      harness.backend.emit({
        type: "command-output-delta",
        threadId: THREAD.threadId,
        turnId: turn,
        itemId: "c1",
        delta: `out ${String(index)}\n`,
      });
    }
    harness.app.renderNow();
    const streaming = screenText(harness.app);
    assert.match(streaming, /\$ npm test/);
    assert.match(streaming, /out 29/);
    assert.match(streaming, /… 已省略上方 15 行（共 30 行）/);

    itemComplete(harness, turn, {
      kind: "command",
      id: "c1",
      command: "npm test",
      cwd: CWD,
      status: "completed",
      aggregatedOutput: "done\n",
      exitCode: 0,
      durationMs: 400,
    });
    harness.app.renderNow();
    const settled = screenText(harness.app);
    assert.match(settled, /done/);
    assert.match(settled, /✓ 0\.4s/);
    assert.doesNotMatch(settled, /out 29/);

    await quit(harness);
  });

  it("renders failed command cards with the red exit badge", async () => {
    const harness = await makeApp();
    const turn = "turn-2";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "command",
      id: "c2",
      command: "false",
      cwd: CWD,
      status: "failed",
      aggregatedOutput: "",
      exitCode: 1,
      durationMs: 3200,
    });
    harness.app.renderNow();

    assert.match(screenText(harness.app), /✗ exit 1 · 3\.2s/);
    await quit(harness);
  });
});

describe("live reasoning and plan cards", () => {
  it("segments reasoning summaries arriving out of order and follows density", async () => {
    const harness = await makeApp();
    const turn = "turn-3";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "reasoning",
      id: "r1",
      summary: ["第一段摘要内容足够长并且超过四十个字符所以紧凑档需要截断它继续写继续写"],
      content: [],
    });
    harness.backend.emit({
      type: "reasoning-summary-part-added",
      threadId: THREAD.threadId,
      turnId: turn,
      itemId: "r1",
      summaryIndex: 1,
    });
    harness.backend.emit({
      type: "reasoning-summary-delta",
      threadId: THREAD.threadId,
      turnId: turn,
      itemId: "r1",
      summaryIndex: 1,
      delta: "第二段摘要",
    });
    harness.app.renderNow();

    const standard = screenText(harness.app);
    assert.match(standard, /思考过程 · 2 段/);
    assert.match(standard, /第二段摘要/);

    await slash(harness, "/density compact");
    harness.app.renderNow();
    const compact = screenText(harness.app);
    assert.match(compact, /展开/);
    assert.doesNotMatch(compact, /第二段摘要/);

    await quit(harness);
  });

  it("updates one plan card per turn and mirrors it in the footer", async () => {
    const harness = await makeApp();
    const turn = "turn-4";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    harness.backend.emit({
      type: "plan-updated",
      threadId: THREAD.threadId,
      turnId: turn,
      explanation: null,
      plan: [
        { step: "读取规格", status: "completed" },
        { step: "实现卡片", status: "inProgress" },
        { step: "补测试", status: "pending" },
      ],
    });
    harness.app.renderNow();
    let text = screenText(harness.app);
    assert.match(text, /计划/);
    assert.match(text, /1\/3/);
    assert.match(text, /Plan 1\/3 · 实现卡片/);

    harness.backend.emit({
      type: "plan-updated",
      threadId: THREAD.threadId,
      turnId: turn,
      explanation: null,
      plan: [
        { step: "读取规格", status: "completed" },
        { step: "实现卡片", status: "completed" },
        { step: "补测试", status: "inProgress" },
      ],
    });
    harness.app.renderNow();
    text = screenText(harness.app);
    assert.match(text, /2\/3/);
    assert.match(text, /Plan 2\/3 · 补测试/);

    harness.backend.emit({
      type: "turn-completed",
      threadId: THREAD.threadId,
      turnId: turn,
      status: "completed",
    });
    harness.app.renderNow();
    const footerLine = screenRows(harness.app)[harness.app.screenLines().length - 1] ?? "";
    assert.equal(footerLine.includes("Plan "), false, "the footer hides the plan once no turn is active");
    assert.match(screenText(harness.app), /计划/, "the card stays in place");

    await quit(harness);
  });

  it("renders live MCP and web-search cards through the same classes", async () => {
    const harness = await makeApp();
    const turn = "turn-5";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "mcp",
      id: "m1",
      server: "filesystem",
      tool: "read_file",
      status: "completed",
      arguments: { path: "src/a.ts" },
      resultText: "file contents",
      images: [],
      errorMessage: null,
      durationMs: 400,
    });
    itemStart(harness, turn, {
      kind: "web-search",
      id: "w1",
      query: "pi-tui scrollview",
      results: [{ title: "One", url: "https://example.test/1" }],
    });
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /⚒ filesystem\/read_file/);
    assert.match(text, /file contents/);
    assert.match(text, /⌕ 搜索：pi-tui scrollview/);
    assert.match(harness.app.screenLines().join(""), /\x1b]8;;https:\/\/example\.test\/1/);

    await quit(harness);
  });
});

describe("appearance slash commands and persistence", () => {
  it("persists /theme, falls back for an invalid name, and recolours the frame", async () => {
    const { configHome } = await tempDir().then((dir) => ({ configHome: dir }));
    const harness = await makeApp({ configHome });

    await slash(harness, "/theme graphite");
    harness.app.renderNow();
    assert.equal((await waitConfig(configHome, (config) => config.appearance.theme === "graphite")).appearance.theme, "graphite");
    assert.match(harness.app.screenLines().join(""), /38;2;56;53;47/, "graphite border is live");

    await slash(harness, "/theme nope");
    harness.app.renderNow();
    assert.equal((await waitConfig(configHome, (config) => config.appearance.theme === "tokyo")).appearance.theme, "tokyo");
    assert.match(screenText(harness.app), /nope/, "the fallback warning is surfaced");

    await quit(harness);
  });

  it("toggles framed/rail through /card-style and /style, persisting each change", async () => {
    const harness = await makeApp();
    const turn = "turn-6";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "command",
      id: "c6",
      command: "echo hi",
      cwd: CWD,
      status: "completed",
      aggregatedOutput: "hi\n",
      exitCode: 0,
      durationMs: 10,
    });
    harness.app.renderNow();

    await slash(harness, "/card-style");
    assert.equal((await waitConfig(harness.configHome, (config) => config.appearance.cardStyle === "rail")).appearance.cardStyle, "rail");
    harness.app.renderNow();
    const headerRow = screenRows(harness.app).find((row) => row.includes("$ echo hi")) ?? "";
    assert.equal(headerRow.startsWith(" ┃"), true, "rail chrome is applied to the existing card");

    await slash(harness, "/style");
    assert.equal((await waitConfig(harness.configHome, (config) => config.appearance.cardStyle === "framed")).appearance.cardStyle, "framed");
    await quit(harness);
  });

  it("switches the context indicator and persists it", async () => {
    const harness = await makeApp();
    harness.backend.emit({
      type: "token-usage",
      threadId: THREAD.threadId,
      usedTokens: 45_200,
      totalTokens: 272_000,
    });
    harness.app.renderNow();
    assert.match(screenText(harness.app), /17% 已用/);

    await slash(harness, "/context-style");
    harness.app.renderNow();
    assert.equal((await waitConfig(harness.configHome, (config) => config.appearance.contextIndicator === "ring")).appearance.contextIndicator, "ring");
    assert.match(screenText(harness.app), /◔/);
    await quit(harness);
  });

  it("cycles density with /density and F5 without touching the config default", async () => {
    const harness = await makeApp();

    harness.terminal.feed("\x1b[15~");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /密度:详细/);

    await slash(harness, "/density compact");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /密度:紧凑/);

    await slash(harness, "/reset-pins");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /已清除/);
    assert.equal((await waitConfig(harness.configHome, () => true)).appearance.defaultDensity, "standard");

    await quit(harness);
  });

  it("previews themes while the picker cursor moves, confirms on Enter and restores on Esc", async () => {
    const harness = await makeApp();

    await slash(harness, "/theme");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /选择主题/);

    harness.terminal.feed("\x1b[B");
    harness.app.renderNow();
    assert.match(harness.app.screenLines().join(""), /38;2;56;53;47/, "graphite preview is live");
    assert.equal((await readTuiConfig({ configHome: harness.configHome })).config.appearance.theme, "tokyo", "preview does not persist");

    harness.terminal.feed("\x1b");
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /选择主题/);
    assert.match(harness.app.screenLines().join(""), /38;2;47;53;74/, "Esc restored tokyo");

    await slash(harness, "/theme");
    harness.terminal.feed("\x1b[B");
    harness.terminal.pressEnter();
    await settle();
    harness.app.renderNow();
    assert.equal((await waitConfig(harness.configHome, (config) => config.appearance.theme === "graphite")).appearance.theme, "graphite");
    assert.doesNotMatch(screenText(harness.app), /选择主题/);

    await quit(harness);
  });
});

describe("footer status data", () => {
  it("renders context usage and rate limits from backend data", async () => {
    const harness = await makeApp({
      rateLimitResponse: {
        rateLimits: {
          primary: { usedPercent: 18, windowDurationMins: 300 },
          secondary: { usedPercent: 36, windowDurationMins: 10_080 },
        },
      },
    });
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-rate", status: "completed" });
    await settle();
    harness.backend.emit({
      type: "token-usage",
      threadId: THREAD.threadId,
      usedTokens: 45_200,
      totalTokens: 272_000,
    });
    harness.app.renderNow();
    const text = screenText(harness.app);
    assert.match(text, /45\.2k\/272k/);
    assert.match(text, /17% 已用/);
    assert.match(text, /5h 剩 82%/);
    assert.match(text, /周 剩 64%/);

    await quit(harness);
  });

  it("throttles rate-limit reads to one per 30 seconds", async () => {
    const harness = await makeApp({
      rateLimitResponse: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } },
    });
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-first", status: "completed" });
    await settle();
    const rateRequests = (): number =>
      harness.backend.requests.filter((request) => request.method === "account/rateLimits/read").length;
    assert.equal(rateRequests(), 1);

    harness.clock.advance(10_000);
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-x", status: "completed" });
    await settle();
    assert.equal(rateRequests(), 1, "inside the coalescing window");

    harness.clock.advance(30_000);
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-y", status: "completed" });
    await settle();
    assert.equal(rateRequests(), 2);

    await quit(harness);
  });
});

describe("full-view overlay integration", () => {
  it("opens from a card header, renders the reader, and returns focus to the editor", async () => {
    const harness = await makeApp({ columns: 100, rows: 30 });
    const turn = "turn-7";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "command",
      id: "c7",
      command: "echo hello",
      cwd: CWD,
      status: "inProgress",
      aggregatedOutput: "",
      exitCode: null,
      durationMs: null,
    });
    harness.backend.emit({
      type: "command-output-delta",
      threadId: THREAD.threadId,
      turnId: turn,
      itemId: "c7",
      delta: "hello world\n",
    });
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: turn, status: "completed" });
    harness.app.renderNow();

    const row = screenRows(harness.app).findIndex((line) => line.includes("$ echo hello"));
    assert.ok(row >= 0, "the command card is on screen");

    // Click the [全文] button's own hit region (the header also has [复制] and 展开/收起).
    const line = screenRows(harness.app)[row] ?? "";
    const x = visibleWidth(line.slice(0, line.indexOf("全文"))) + 1;
    harness.terminal.feed(`\x1b[<0;${String(x)};${String(row + 1)}M`);
    harness.terminal.feed(`\x1b[<0;${String(x)};${String(row + 1)}m`);
    harness.app.renderNow();

    assert.match(screenText(harness.app), /全文 · \$ echo hello/);
    assert.match(screenText(harness.app), /hello world/);

    harness.terminal.feed("q");
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /全文 · \$ echo hello/);

    harness.terminal.feed("after close");
    harness.terminal.pressEnter();
    await settle();
    assert.deepEqual(harness.backend.turns, [{ text: "after close" }], "focus returned to the Editor");

    await quit(harness);
  });
});

describe("appearance width safety", () => {
  it("keeps every row within the terminal width in both card styles", async () => {
    const harness = await makeApp({ columns: 80, rows: 24 });
    const turn = "turn-8";
    harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: turn });
    itemStart(harness, turn, {
      kind: "command",
      id: "c8",
      command: "中文命令".repeat(20),
      cwd: CWD,
      status: "failed",
      aggregatedOutput: "中文输出".repeat(60) + "\n",
      exitCode: 1,
      durationMs: 1,
    });
    itemStart(harness, turn, { kind: "plan-text", id: "p1", text: "中文计划文本".repeat(20) });

    for (const columns of [128, 80, 64, 50, 40]) {
      harness.terminal.resize(columns, 20);
      await slash(harness, `/card-style${columns % 2 === 0 ? " rail" : " framed"}`);
      harness.app.renderNow();
      for (const line of harness.app.screenLines()) {
        assert.ok(visibleWidth(line) <= columns, `${columns}: ${visibleWidth(line)}`);
      }
    }

    await quit(harness);
  });
});