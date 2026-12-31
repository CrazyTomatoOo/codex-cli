import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit, type CreateAppOptions } from "../src/ui/app.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

interface Harness {
  readonly app: App;
  readonly terminal: MockTerminal;
  readonly backend: FakeBackend;
  readonly exit: Promise<AppExit>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const settle = async (): Promise<void> => {
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flush();
};

async function makeApp(columns = 100, rows = 40): Promise<Harness> {
  const terminal = new MockTerminal(columns, rows);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/23-mermaid",
    packageVersion: "0.0.1",
    clock: new FakeClock(),
  } as CreateAppOptions);
  const exit = app.start();
  app.renderNow();
  return { app, terminal, backend, exit };
}

const screenRows = (app: App): string[] => app.screenLines().map((line) => stripTerminalSequences(line));
const screenText = (app: App): string => screenRows(app).join("\n");

function startTurn(harness: Harness, turnId: string): void {
  harness.backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId });
}

function startAgentMessage(harness: Harness, turnId: string, itemId: string): void {
  harness.backend.emit({
    type: "item-started",
    threadId: THREAD.threadId,
    turnId,
    item: { kind: "agent-message", id: itemId, text: "" } as never,
  });
}

function agentDelta(harness: Harness, turnId: string, itemId: string, delta: string): void {
  harness.backend.emit({ type: "agent-message-delta", threadId: THREAD.threadId, turnId, itemId, delta });
}

/** 1-based mouse x of the first glyph of `label` on a frame row. */
function labelColumn(harness: Harness, row: number, label: string): number {
  const line = screenRows(harness.app)[row] ?? "";
  return visibleWidth(line.slice(0, line.indexOf(label))) + 1;
}

function clickAt(harness: Harness, column: number, row: number): void {
  harness.terminal.feed(`\x1b[<0;${String(column)};${String(row + 1)}M`);
  harness.terminal.feed(`\x1b[<0;${String(column)};${String(row + 1)}m`);
}

async function quit(harness: Harness): Promise<void> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  await settle();
  await harness.exit;
}

const WIDE =
  "flowchart LR\n" +
  Array.from({ length: 14 }, (_, index) => `  N${String(index)}[节点标签${String(index)}] --> N${String(index + 1)}[节点标签${String(index + 1)}]`).join("\n") +
  "\n";

describe("mermaid in the live timeline", () => {
  it("renders a fenced block from a streamed reply as a diagram card and zooms it", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-1");
    startAgentMessage(harness, "turn-1", "a1");
    agentDelta(harness, "turn-1", "a1", "架构如下：\n\n```mermaid\nflowchart LR\n  A[甲节点] --> B[乙节点]\n```\n\n就这样。\n");
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "completed" });
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /架构如下/);
    assert.match(text, /◇ Mermaid · 流程图/);
    assert.match(text, /甲节点/);
    assert.match(text, /就这样/);
    for (const line of harness.app.screenLines()) assert.ok(visibleWidth(line) <= 100);

    const row = screenRows(harness.app).findIndex((line) => line.includes("◇ Mermaid"));
    assert.ok(row >= 0, "the mermaid card header is on screen");
    clickAt(harness, labelColumn(harness, row, "放大"), row);
    harness.app.renderNow();

    const zoomed = screenText(harness.app);
    assert.match(zoomed, /放大 · Mermaid · 流程图/);
    assert.match(zoomed, /甲节点/);
    assert.match(zoomed, /m 切换/);

    harness.terminal.feed("m");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /flowchart LR/);

    harness.terminal.feed("q");
    harness.app.renderNow();
    assert.doesNotMatch(screenText(harness.app), /放大 · Mermaid/);

    harness.terminal.type("after close");
    harness.terminal.pressEnter();
    await settle();
    assert.deepEqual(harness.backend.turns.at(-1)?.text, "after close", "focus returned to the editor");

    await quit(harness);
  });

  it("folds a >120-column diagram and still pans the complete drawing in the zoom overlay", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-2");
    startAgentMessage(harness, "turn-2", "a2");
    agentDelta(harness, "turn-2", "a2", "```mermaid\n" + WIDE + "```\n");
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-2", status: "completed" });
    harness.app.renderNow();

    const text = screenText(harness.app);
    assert.match(text, /◇ 流程图 · 整图 256 列 × 3 行/);
    assert.match(text, /超宽 256 > 95 列/, "the budget names the available width, not the hard cap");
    assert.equal(/[┌└]/.test(text), false, "the inline view does not draw a truncated half");

    const row = screenRows(harness.app).findIndex((line) => line.includes("◇ Mermaid"));
    clickAt(harness, labelColumn(harness, row, "放大"), row);
    harness.app.renderNow();
    assert.match(screenText(harness.app), /放大 · Mermaid · 流程图/);

    for (let press = 0; press < 20; press++) harness.terminal.feed("\x1b[C");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /节点标签14/, "the far end of the wide drawing is reachable");

    harness.terminal.feed("0");
    harness.app.renderNow();
    assert.match(screenText(harness.app), /节点标签0/);

    harness.terminal.feed("q");
    await quit(harness);
  });

  it("recolours the diagram when the theme switches at runtime", async () => {
    const harness = await makeApp();
    startTurn(harness, "turn-3");
    startAgentMessage(harness, "turn-3", "a3");
    agentDelta(harness, "turn-3", "a3", "```mermaid\nflowchart LR\n  A[甲节点] --> B[乙节点]\n```\n");
    harness.backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-3", status: "completed" });
    harness.app.renderNow();

    const tokyo = harness.app.screenLines().join("\n");
    assert.ok(tokyo.includes("\x1b[38;2;47;53;74m"), "tokyo border colours the boxes");

    harness.terminal.type("/theme ocean");
    harness.terminal.pressEnter();
    await settle();
    harness.app.renderNow();

    const ocean = harness.app.screenLines().join("\n");
    assert.ok(ocean.includes("\x1b[38;2;30;58;79m"), "ocean border replaces it");
    assert.equal(ocean.includes("\x1b[38;2;47;53;74m"), false);

    await quit(harness);
  });
});