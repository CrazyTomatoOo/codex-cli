import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { createApp, type App, type AppExit } from "../src/ui/app.js";
import { FAKE_THREAD, FakeBackend } from "./helpers/fake-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = FAKE_THREAD;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly app: App;
  readonly backend: FakeBackend;
  readonly terminal: MockTerminal;
  readonly exit: Promise<AppExit>;
}

async function makeApp(): Promise<Harness> {
  const terminal = new MockTerminal(100, 30);
  const backend = new FakeBackend();
  const app = createApp({
    terminal,
    backend,
    threadInfo: THREAD,
    cwd: CWD,
    homeDir: "/Users/tester",
    gitBranch: "ticket/19-diff",
    packageVersion: "0.0.1",
    clock: new FakeClock(),
  });
  const exit = app.start();
  app.renderNow();
  return { app, backend, terminal, exit };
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
  throw new Error(`text not found: ${needle}`);
}

function clickAt(harness: Harness, target: { row: number; column: number }): void {
  const x = target.column + 1;
  const y = target.row + 1;
  harness.terminal.feed(`\x1b[<0;${x};${y}M`);
  harness.terminal.feed(`\x1b[<0;${x};${y}m`);
  harness.app.renderNow();
}

const protocolChange = (path: string, diff: string, type: "update" | "add" = "update"): Record<string, unknown> => ({
  path,
  kind: { type, move_path: null },
  diff,
});

async function quit(harness: Harness): Promise<void> {
  harness.terminal.type("/quit");
  harness.terminal.pressEnter();
  await flush();
  await harness.exit;
}

function fileChangeItem(id: string, changes: readonly Record<string, unknown>[], status = "inProgress"): Record<string, unknown> {
  return {
    kind: "file-change",
    id,
    status,
    changes: changes.map((change) => {
      const kind = change["kind"] as { type: "update" | "add" | "delete"; move_path: string | null };
      return {
        path: change["path"] as string,
        kind: kind.type,
        movePath: kind.type === "update" ? kind.move_path : null,
        diff: change["diff"] as string,
      };
    }),
    raw: { type: "fileChange", id, status, changes },
  };
}

describe("file change card in the live timeline", () => {
  it("refreshes the same card in place on patchUpdated without duplicating it", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;
    const threadId = THREAD.threadId;

    backend.emit({ type: "turn-started", threadId, turnId: "turn-1" });
    backend.emit({
      type: "item-started",
      threadId,
      turnId: "turn-1",
      item: fileChangeItem("f1", [protocolChange("src/a.ts", "@@ -1 +1 @@\n-before\n+after")]) as never,
    });
    app.renderNow();
    assert.match(screenText(app), /修改 1 个文件/);
    assert.match(screenText(app), /after/);

    backend.emit({
      type: "file-change-patch-updated",
      threadId,
      turnId: "turn-1",
      itemId: "f1",
      changes: [protocolChange("src/a.ts", "@@ -1 +1 @@\n-before\n+newer"), protocolChange("src/b.ts", "created\n", "add")],
    });
    app.renderNow();

    const text = screenText(app);
    assert.match(text, /修改 2 个文件/);
    assert.match(text, /newer/);
    assert.match(text, /A src\/b\.ts \+1/);
    assert.equal((text.match(/修改 2 个文件/g) ?? []).length, 1, "no duplicate card");

    backend.emit({
      type: "item-completed",
      threadId,
      turnId: "turn-1",
      item: fileChangeItem("f1", [], "completed") as never,
    });
    app.renderNow();

    assert.match(screenText(app), /newer/, "an empty completed payload keeps the streamed patches");
    assert.equal((screenText(app).match(/修改 2 个文件/g) ?? []).length, 1);

    backend.emit({ type: "turn-completed", threadId, turnId: "turn-1", status: "completed" });
    app.renderNow();
    await quit(harness);
  });

  it("applies turn/diff/updated to the matching file in place and ignores unowned files", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;
    const threadId = THREAD.threadId;

    backend.emit({ type: "turn-started", threadId, turnId: "turn-1" });
    backend.emit({
      type: "item-started",
      threadId,
      turnId: "turn-1",
      item: fileChangeItem("f1", [
        protocolChange("src/a.ts", "@@ -1 +1 @@\n-old\n+new"),
        protocolChange("src/b.ts", "@@ -1 +1 @@\n-before\n+after"),
      ]) as never,
    });
    app.renderNow();

    backend.emit({
      type: "turn-diff-updated",
      threadId,
      turnId: "turn-1",
      diff: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-old",
        "+from aggregate",
        "diff --git a/src/c.ts b/src/c.ts",
        "--- /dev/null",
        "+++ b/src/c.ts",
        "@@ -0,0 +1 @@",
        "+unowned file",
      ].join("\n"),
    });
    app.renderNow();

    const text = screenText(app);
    assert.match(text, /from aggregate/);
    assert.equal(text.includes("unowned file"), false, "unowned files do not create a section");
    assert.equal((text.match(/修改 2 个文件/g) ?? []).length, 1);
    assert.equal((text.match(/M src\/a\.ts/g) ?? []).length, 1);

    backend.emit({ type: "turn-completed", threadId, turnId: "turn-1", status: "completed" });
    app.renderNow();
    await quit(harness);
  });
});

describe("pin-all commands reach diff sections (C3)", () => {
  it("/collapse-all hides and /expand-all reopens every file section", async () => {
    const harness = await makeApp();
    const { app, backend } = harness;
    backend.emit({ type: "turn-started", threadId: THREAD.threadId, turnId: "turn-1" });
    backend.emit({
      type: "item-completed",
      threadId: THREAD.threadId,
      turnId: "turn-1",
      item: fileChangeItem("f1", [protocolChange("src/a.ts", "@@ -1,2 +1,2 @@\n-const NEEDLE = 1;\n+const NEEDLE = 2;\n")], "completed") as never,
    });
    backend.emit({ type: "turn-completed", threadId: THREAD.threadId, turnId: "turn-1", status: "completed" });
    await flush();
    app.renderNow();
    assert.match(screenText(app), /NEEDLE/, "the section starts expanded");

    // The reader pins this section closed by clicking its header.
    clickAt(harness, locate(app, "src/a.ts"));
    assert.doesNotMatch(screenText(app), /NEEDLE/, "the pinned-closed section hides its diff");

    harness.terminal.type("/collapse-all");
    harness.terminal.pressEnter();
    await flush();
    await flush();
    app.renderNow();
    assert.doesNotMatch(screenText(app), /NEEDLE/, "the card is collapsed");

    harness.terminal.type("/expand-all");
    harness.terminal.pressEnter();
    await flush();
    await flush();
    app.renderNow();
    assert.match(screenText(app), /NEEDLE/, "/expand-all reopens a section that was pinned closed");

    await quit(harness);
  });
});
