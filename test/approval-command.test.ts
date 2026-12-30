import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { CommandApprovalDialog } from "../src/ui/overlays/approval-command.js";

/**
 * Command approval dialog (`interaction-approvals-steer.md` §1.1):
 * - `availableDecisions`-driven vertical list, verbatim decision payloads;
 * - preview/full-view Esc layering, `cancel` never on Esc or a letter;
 * - network-context and `humanCommand` special forms.
 */

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
const longScript = Array.from({ length: 30 }, (_, index) => `echo line-${String(index + 1)}`).join("\n");

interface Harness {
  readonly dialog: CommandApprovalDialog;
  readonly results: unknown[];
  readonly render: (width?: number) => readonly string[];
  readonly rows: (width?: number) => string[];
  readonly plain: (width?: number) => string;
  readonly press: (...keys: string[]) => void;
}

function makeDialog(
  params: Record<string, unknown>,
  options: { maxHeight?: number; pending?: number; width?: number } = {},
): Harness {
  const results: unknown[] = [];
  const dialog = new CommandApprovalDialog({
    params,
    theme,
    maxHeight: options.maxHeight ?? 30,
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

function command(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "command",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    startedAtMs: 1,
    environmentId: null,
    command: "git status --short",
    cwd: "/repo",
    reason: null,
    availableDecisions: null,
    ...overrides,
  };
}

describe("CommandApprovalDialog decision list", () => {
  it("falls back to the four default decisions, highlights accept, and renders a width-safe frame", () => {
    const harness = makeDialog(command(), { width: 60 });
    const lines = harness.render(60);

    assert.ok(lines.length <= 30);
    for (const line of lines) assert.equal(visibleWidth(line), 60);
    const text = harness.rows(60);
    assert.match(text[0] ?? "", /^╭─ 命令执行审批/);
    assert.match(text[0] ?? "", /╮$/);
    assert.match(text.join("\n"), /\$ git status --short/);
    assert.match(text.join("\n"), /▸ \[y\] 批准一次/);
    assert.match(text.join("\n"), /\[s\] 本会话内允许同类命令/);
    assert.match(text.join("\n"), /\[n\] 拒绝本次/);
    assert.match(text.join("\n"), /中止当前 Turn/);
  });

  it("renders only the server-provided availableDecisions in their order", () => {
    const harness = makeDialog(command({ availableDecisions: ["decline", "cancel"] }));
    const text = harness.plain();

    assert.match(text, /\[n\] 拒绝本次/);
    assert.match(text, /中止当前 Turn/);
    assert.doesNotMatch(text, /批准一次/);
    assert.doesNotMatch(text, /本会话内允许/);
    assert.match(text, /▸ .*拒绝本次/, "the first remaining entry is highlighted");
  });

  it("shows the pending badge only when more than one request waits", () => {
    assert.match(makeDialog(command(), { pending: 3 }).plain(), /待处理 3/);
    assert.doesNotMatch(makeDialog(command(), { pending: 1 }).plain(), /待处理/);
  });

  it("returns the decision enum verbatim for y, s and n", () => {
    const y = makeDialog(command());
    y.press("y");
    assert.deepEqual(y.results, [{ decision: "accept" }]);

    const s = makeDialog(command());
    s.press("s");
    assert.deepEqual(s.results, [{ decision: "acceptForSession" }]);

    const n = makeDialog(command());
    n.press("n");
    assert.deepEqual(n.results, [{ decision: "decline" }]);
  });

  it("returns the execpolicy amendment object byte-for-byte, snake_case keys included, on p", () => {
    const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } };
    const harness = makeDialog(command({ availableDecisions: ["accept", rule] }));
    const text = harness.plain();

    assert.match(text, /\[p\] 保存执行规则并允许/);
    assert.match(text, /规则: \["git","status"\]/);

    harness.press("p");
    assert.deepEqual(harness.results, [{ decision: rule }]);
    assert.deepEqual(Object.keys(harness.results[0] as Record<string, unknown>), ["decision"]);
    assert.deepEqual(Object.keys((harness.results[0] as { decision: Record<string, unknown> }).decision), [
      "acceptWithExecpolicyAmendment",
    ]);
  });

  it("offers the network policy amendment without a letter shortcut and shows host and action", () => {
    const amendment = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "registry.npmjs.org", action: "allow" } } };
    const harness = makeDialog(command({ availableDecisions: ["decline", amendment] }));
    const text = harness.plain();

    assert.match(text, /registry\.npmjs\.org/);
    assert.match(text, /allow/);
    assert.match(text, /\[ \]/);

    harness.press("p", "a");
    assert.deepEqual(harness.results, []);

    harness.press(DOWN);
    harness.press(ENTER);
    assert.deepEqual(harness.results, [{ decision: amendment }]);
  });

  it("selects the Nth entry and confirms with a digit, and never confirms cancel with a letter", () => {
    const harness = makeDialog(command());
    harness.press("4");
    assert.deepEqual(harness.results, [{ decision: "cancel" }]);

    const esc = makeDialog(command());
    esc.press(ESC);
    assert.deepEqual(esc.results, [{ decision: "decline" }], "Esc is the minimum negative, never cancel");

    const letter = makeDialog(command());
    letter.press("c");
    assert.deepEqual(letter.results, []);
  });

  it("moves the highlight with the arrow keys and confirms the selected entry", () => {
    const harness = makeDialog(command());
    harness.press(DOWN, DOWN);
    harness.press(ENTER);
    assert.deepEqual(harness.results, [{ decision: "decline" }]);
  });

  it("confirms the clicked decision row with the mouse", () => {
    const harness = makeDialog(command());
    const plain = harness.rows();
    const row = plain.findIndex((line) => line.includes("[s] 本会话内允许同类命令"));

    harness.dialog.handleMouse?.({ type: "click", button: "left", x: 2, y: row, width: 80, height: plain.length, screenX: 2, screenY: row, shift: false, alt: false, ctrl: false });

    assert.deepEqual(harness.results, [{ decision: "acceptForSession" }]);
  });

  it("accepts Ctrl+C as the dialog's Esc minimum negative", () => {
    const harness = makeDialog(command());
    harness.press("\x03");
    assert.deepEqual(harness.results, [{ decision: "decline" }]);
  });
});

describe("CommandApprovalDialog long-command preview", () => {
    it("previews the first 12 lines, labels the total, and keeps line 13 out", () => {
    const harness = makeDialog(command({ command: longScript }), { maxHeight: 40 });
    const text = harness.plain();

    assert.match(text, /多行脚本（共 30 行）/);
    assert.match(text, /echo line-1\b/);
    assert.match(text, /echo line-12\b/);
    assert.doesNotMatch(text, /echo line-13\b/);
    assert.match(text, /按 v 展开/);
    assert.equal(harness.dialog.expanded, false);
  });

  it("expands in place on v, scrolls with arrows and PgUp/PgDn, and returns to preview on the first Esc", () => {
    const harness = makeDialog(command({ command: longScript }), { maxHeight: 22 });

    harness.press("v");
    assert.equal(harness.dialog.expanded, true);
    assert.match(harness.plain(), /echo line-1\b/);

    harness.press(PAGE_DOWN, PAGE_DOWN);
    assert.doesNotMatch(harness.plain(), /echo line-1\b/);
    assert.match(harness.plain(), /echo line-2\d\b/);

    harness.press(ESC);
    assert.equal(harness.dialog.expanded, false);
    assert.deepEqual(harness.results, [], "the first Esc only leaves the full view");
    assert.match(harness.plain(), /echo line-1\b/);

    harness.press(ESC);
    assert.deepEqual(harness.results, [{ decision: "decline" }]);
  });

  it("toggles the full view back to the preview on the second v", () => {
    const harness = makeDialog(command({ command: longScript }));
    harness.press("v");
    harness.press("v");
    assert.equal(harness.dialog.expanded, false);
    assert.match(harness.plain(), /按 v 展开/);
  });
});

describe("CommandApprovalDialog special parameter shapes", () => {
  it("renders a network approval header, host, protocol and reason without an empty $ command block", () => {
    const harness = makeDialog(
      command({
        command: null,
        cwd: null,
        networkApprovalContext: { host: "api.github.com", protocol: "https" },
        reason: "fetch release metadata",
      }),
    );
    const text = harness.plain();

    assert.match(text, /网络访问审批/);
    assert.match(text, /api\.github\.com/);
    assert.match(text, /https/);
    assert.match(text, /fetch release metadata/);
    assert.doesNotMatch(text, /\$ ?$/m);
    assert.doesNotMatch(text, /命令执行审批/);
  });

  it("filters session and execpolicy grants for an unexpected humanCommand request", () => {
    const execpolicy = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm"] } };
    const harness = makeDialog(
      command({
        kind: "humanCommand",
        availableDecisions: ["accept", "acceptForSession", execpolicy, "decline", "cancel"],
      }),
    );
    const text = harness.plain();

    assert.match(text, /需本人一次性确认/);
    assert.match(text, /\[y\] 批准一次/);
    assert.match(text, /\[n\] 拒绝本次/);
    assert.doesNotMatch(text, /本会话内允许/);
    assert.doesNotMatch(text, /保存执行规则/);
  });

  it("shows an interrupt scrim and ignores decision keys while the turn is being interrupted", () => {
    const harness = makeDialog(command());
    harness.dialog.setInterrupting(true);
    const text = harness.plain();

    assert.match(text, /正在中断/);
    assert.doesNotMatch(text, /▸/);
    harness.press("y", ENTER, "4");
    assert.deepEqual(harness.results, []);
  });

  it("never exceeds the 75%-of-screen height cap it is handed", () => {
    const harness = makeDialog(command({ command: longScript }), { maxHeight: 15 });
    assert.equal(harness.render(60).length, 15);
    harness.press("v");
    assert.equal(harness.render(60).length, 15);
  });
});