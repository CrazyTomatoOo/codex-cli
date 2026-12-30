import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import type { FileChangeInput } from "../src/render/diff-engine.js";
import { FileChangeApprovalDialog } from "../src/ui/overlays/approval-file-change.js";

/**
 * File-change approval dialog (`interaction-approvals-steer.md` §1.2):
 * fixed four decisions, the #19 diff preview as its body (stats + first 8 rows per file),
 * an in-place full-diff scroll, and a snapshot that does not jitter when background patches
 * keep arriving.
 */

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

function update(path: string, lines: number): FileChangeInput {
  const body = Array.from({ length: lines }, (_, index) => `+line-${String(index + 1)}`).join("\n");
  return {
    path,
    kind: "update",
    movePath: null,
    diff: `@@ -1,${String(lines)} +1,${String(lines)} @@\n ${Array.from({ length: lines }, (_, index) => `context-${String(index + 1)}`).join("\n ")}\n${body}`,
  };
}

interface Harness {
  readonly dialog: FileChangeApprovalDialog;
  readonly results: unknown[];
  readonly render: (width?: number) => readonly string[];
  readonly rows: (width?: number) => string[];
  readonly plain: (width?: number) => string;
  readonly press: (...keys: string[]) => void;
}

function makeDialog(
  changes: readonly FileChangeInput[],
  params: Record<string, unknown> = {},
  options: { maxHeight?: number; pending?: number; width?: number } = {},
): Harness {
  const results: unknown[] = [];
  const dialog = new FileChangeApprovalDialog({
    params: { threadId: "t", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, ...params },
    changes,
    theme,
    maxHeight: options.maxHeight ?? 40,
    pendingCount: () => options.pending ?? 1,
    requestRender: () => {},
    onDecide: (result) => results.push(result),
  });
  const width = options.width ?? 80;
  const render = (w: number = width): readonly string[] => dialog.render(w);
  const rows = (w: number = width): string[] => render(w).map((line) => stripTerminalSequences(line));
  return {
    dialog,
    results,
    render,
    rows,
    plain: (w: number = width) => rows(w).join("\n"),
    press: (...keys) => {
      for (const key of keys) dialog.handleInput(key);
    },
  };
}

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const PAGE_DOWN = "\x1b[6~";
const CTRL_C = "\x03";

describe("FileChangeApprovalDialog", () => {
  it("renders the four fixed decisions and replies with each verbatim decision", () => {
    const harness = makeDialog([update("src/a.ts", 12)]);
    const text = harness.plain();

    assert.match(text, /修改 1 个文件/);
    assert.match(text, /src\/a\.ts/);
    assert.match(text, /\[y\] 批准一次/);
    assert.match(text, /\[s\] 本会话内允许/);
    assert.match(text, /\[n\] 拒绝本次/);
    assert.match(text, /中止当前 Turn/);
    assert.match(text, /▸ .*批准一次/);

    const y = makeDialog([update("src/a.ts", 2)]);
    y.press("y");
    assert.deepEqual(y.results, [{ decision: "accept" }]);

    const s = makeDialog([update("src/a.ts", 2)]);
    s.press("s");
    assert.deepEqual(s.results, [{ decision: "acceptForSession" }]);

    const n = makeDialog([update("src/a.ts", 2)]);
    n.press("n");
    assert.deepEqual(n.results, [{ decision: "decline" }]);

    const cancel = makeDialog([update("src/a.ts", 2)]);
    cancel.press(DOWN, DOWN, DOWN, ENTER);
    assert.deepEqual(cancel.results, [{ decision: "cancel" }]);
  });

  it("previews the first 8 rows per file and keeps row 9 out", () => {
    const harness = makeDialog([update("src/a.ts", 20)], {}, { maxHeight: 40 });
    const text = harness.plain();

    assert.match(text, /context-8/);
    assert.doesNotMatch(text, /context-9\b/);
  });

  it("shows grantRoot and reason when the server sends them", () => {
    const harness = makeDialog([update("src/a.ts", 2)], { grantRoot: "/Users/tester/repo", reason: "write outside the workspace" });
    const text = harness.plain();

    assert.match(text, /授权根目录：\/Users\/tester\/repo/);
    assert.match(text, /write outside the workspace/);
  });

  it("switches to a self-slicing full diff on v, and the first Esc returns to the preview", () => {
    const harness = makeDialog([update("src/a.ts", 80)], {}, { maxHeight: 22 });

    harness.press("v");
    assert.equal(harness.dialog.expanded, true);
    assert.match(harness.plain(), /context-1\b/);

    harness.press(PAGE_DOWN, PAGE_DOWN);
    assert.doesNotMatch(harness.plain(), /context-1\b/);
    assert.match(harness.plain(), /context-3\d\b/);

    harness.press(ESC);
    assert.equal(harness.dialog.expanded, false);
    assert.deepEqual(harness.results, []);
    assert.match(harness.plain(), /context-1\b/);

    harness.press(ESC);
    assert.deepEqual(harness.results, [{ decision: "decline" }]);
  });

  it("treats Ctrl+C as the dialog's Esc, including the full-view collapse", () => {
    const harness = makeDialog([update("src/a.ts", 40)]);
    harness.press("v", CTRL_C);
    assert.equal(harness.dialog.expanded, false);
    assert.deepEqual(harness.results, []);

    harness.press(CTRL_C);
    assert.deepEqual(harness.results, [{ decision: "decline" }]);
  });

  it("renders a stable snapshot that does not jitter as background patch updates arrive", () => {
    const source: FileChangeInput[] = [update("src/a.ts", 3)];
    const harness = makeDialog(source);
    const before = harness.plain();

    // The item's `patchUpdated` keeps replacing `changes` while the dialog is open.
    source[0] = update("src/a.ts", 30);
    source.push(update("src/b.ts", 30));
    const after = harness.plain();

    assert.equal(after, before);
  });

  it("keeps every rendered line width-safe and within the height cap", () => {
    const harness = makeDialog([update("src/a.ts", 3)], {}, { maxHeight: 18, width: 60 });
    const lines = harness.render(60);
    assert.ok(lines.length <= 18);
    for (const line of lines) assert.equal(visibleWidth(line), 60);
  });

  it("scrolls the full diff with the arrow keys inside the dialog", () => {
    const harness = makeDialog([update("src/a.ts", 60)], {}, { maxHeight: 20 });
    harness.press("v");
    const first = harness.plain();
    harness.press(DOWN, DOWN, DOWN, DOWN, DOWN);
    assert.notEqual(harness.plain(), first);
    harness.press(UP, UP, UP, UP, UP);
    assert.equal(harness.plain(), first);
  });
});