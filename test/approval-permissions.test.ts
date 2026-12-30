import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { PermissionsApprovalDialog } from "../src/ui/overlays/approval-permissions.js";

/**
 * Permissions approval dialog (`interaction-approvals-steer.md` §1.3): show the reason, cwd
 * and a summary of the requested network/read/write paths (6 per list, expandable), and
 * offer three whole-group grants — never per-item checkboxes. The reply has **no**
 * `decision` field; a refusal is exactly `{ permissions: {}, scope: "turn" }`.
 */

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

const PERMISSIONS = {
  network: { enabled: true },
  fileSystem: {
    read: Array.from({ length: 10 }, (_, index) => `/repo/read-${String(index + 1)}`),
    write: ["/repo/out/a.ts", "/repo/out/b.ts"],
    globScanMaxDepth: 2,
  },
};

interface Harness {
  readonly dialog: PermissionsApprovalDialog;
  readonly results: unknown[];
  readonly render: (width?: number) => readonly string[];
  readonly rows: (width?: number) => string[];
  readonly plain: (width?: number) => string;
  readonly press: (...keys: string[]) => void;
}

function makeDialog(
  params: Record<string, unknown> = {},
  options: { maxHeight?: number; pending?: number; width?: number } = {},
): Harness {
  const results: unknown[] = [];
  const dialog = new PermissionsApprovalDialog({
    params: { threadId: "t", turnId: "turn-1", itemId: "item-1", startedAtMs: 1, ...params },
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

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

describe("PermissionsApprovalDialog", () => {
  it("shows the reason, cwd, network flag and up to 6 paths per list with a total hint", () => {
    const harness = makeDialog({ params: undefined, permissions: PERMISSIONS, cwd: "/repo", reason: "install dependencies" });
    const text = harness.plain();

    assert.match(text, /权限审批/);
    assert.match(text, /install dependencies/);
    assert.match(text, /\/repo/);
    assert.match(text, /网络访问: 启用/);
    assert.match(text, /\/repo\/read-6/);
    assert.doesNotMatch(text, /\/repo\/read-7/);
    assert.match(text, /共 10 条/);
    assert.match(text, /\/repo\/out\/a\.ts/);
    assert.doesNotMatch(text, /\[\s?\] /, "no per-item checkboxes");
  });

  it("expands the path lists in place on v and collapses on the next Esc without answering", () => {
    const harness = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });

    harness.press("v");
    assert.equal(harness.dialog.expanded, true);
    assert.match(harness.plain(), /\/repo\/read-10/);

    harness.press(ESC);
    assert.equal(harness.dialog.expanded, false);
    assert.deepEqual(harness.results, []);

    harness.press(ESC);
    assert.deepEqual(harness.results, [{ permissions: {}, scope: "turn" }]);
  });

  it("grants the full requested permissions for this turn on y, with no decision field", () => {
    const harness = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    harness.press("y");

    assert.deepEqual(harness.results, [{ permissions: PERMISSIONS, scope: "turn" }]);
    assert.equal("decision" in (harness.results[0] as Record<string, unknown>), false);
  });

  it("grants the full requested permissions for the session on s", () => {
    const harness = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    harness.press("s");

    assert.deepEqual(harness.results, [{ permissions: PERMISSIONS, scope: "session" }]);
  });

  it("declines with exactly { permissions: {}, scope: 'turn' } on n, Esc and Ctrl+C", () => {
    const expected = [{ permissions: {}, scope: "turn" }];

    const n = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    n.press("n");
    assert.deepEqual(n.results, expected);

    const esc = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    esc.press(ESC);
    assert.deepEqual(esc.results, expected);

    const ctrlC = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    ctrlC.press("\x03");
    assert.deepEqual(ctrlC.results, expected);
  });

  it("offers exactly the three whole-group options, decline third and selected only by arrow+Enter", () => {
    const harness = makeDialog({ permissions: PERMISSIONS, cwd: "/repo", reason: null });
    const text = harness.plain();

    assert.match(text, /▸ \[y\] 仅本轮 Turn 授予/);
    assert.match(text, /\[s\] 本会话内授予/);
    assert.match(text, /\[n\] 拒绝授予/);
    assert.equal((text.match(/\[y\]|\[s\]|\[n\]/g) ?? []).length, 3);

    harness.press(DOWN, DOWN, ENTER);
    assert.deepEqual(harness.results, [{ permissions: {}, scope: "turn" }]);
  });

  it("handles a request with no network and no file system gracefully", () => {
    const harness = makeDialog({ permissions: { network: null, fileSystem: null }, cwd: "/repo", reason: null });
    const text = harness.plain();

    assert.match(text, /网络访问: 未申请/);
    assert.match(text, /读取路径: 无/);
    assert.match(text, /写入路径: 无/);
  });
});