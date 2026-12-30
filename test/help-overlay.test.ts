import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { SLASH_COMMANDS } from "../src/ui/slash-commands.js";
import { HelpOverlay } from "../src/ui/help-overlay.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

/**
 * §4.3 — the speed-reference panel: two sections, live key column, filter with layered Esc.
 *
 * The component is rendered directly (no TUI): layout, filtering and key handling are the
 * observable behaviour; the app only wraps it in an overlay.
 */

interface Harness {
  readonly panel: HelpOverlay;
  readonly closed: { count: number };
  setKeys(actionId: string, keys: readonly string[]): void;
}

function makePanel(options: {
  screenRows?: number;
  cardMode?: boolean;
  conflicted?: readonly string[];
  editorOverrides?: readonly string[];
} = {}): Harness {
  const keys = new Map<string, readonly string[]>();
  const closed = { count: 0 };
  const panel = new HelpOverlay({
    theme,
    screenRows: () => options.screenRows ?? 40,
    keysFor: (actionId) => keys.get(actionId) ?? [],
    isConflicted: (actionId) => (options.conflicted ?? []).includes(actionId),
    isEditorOverride: (actionId) => (options.editorOverrides ?? []).includes(actionId),
    currentContext: () => (options.cardMode === true ? "card-mode" : "global"),
    commands: SLASH_COMMANDS,
    onClose: () => {
      closed.count += 1;
    },
  });
  return {
    panel,
    closed,
    setKeys: (actionId, value) => keys.set(actionId, value),
  };
}

const text = (panel: HelpOverlay, width = 96): string => panel.render(width).map((line) => stripTerminalSequences(line)).join("\n");

const press = (panel: HelpOverlay, data: string): void => panel.handleInput(data);

/** Character index -> terminal column: CJK glyphs are two columns wide. */
function columnOf(line: string, needle: string): number {
  return visibleWidth(line.slice(0, line.indexOf(needle)));
}

function click(panel: HelpOverlay, x: number, y: number): void {
  const event = { type: "click", button: "left", x, y, width: 96, height: 30, screenX: x, screenY: y, shift: false, alt: false, ctrl: false } as TuiMouseEvent;
  panel.handleMouse(event);
}

describe("help panel layout", () => {
  it("renders a bordered frame at the requested width", () => {
    const { panel } = makePanel();
    const lines = panel.render(96);
    for (const line of lines) assert.equal(visibleWidth(line), 96, "every row is padded to width");
    const plain = lines.map((line) => stripTerminalSequences(line));
    assert.match(plain[0] ?? "", /^╭─ 快捷键与命令/);
    assert.match(plain.at(-1) ?? "", /^╰─+╯$/);
  });

  it("shows both section tabs and marks the active one", () => {
    const { panel } = makePanel();
    const shown = text(panel);
    assert.match(shown, /\[快捷键\]/);
    assert.match(shown, /\[\/ 命令\]/);
  });

  it("renders the three key columns with live keys and 未绑定 for []", () => {
    const harness = makePanel();
    harness.setKeys("codex.density-cycle", ["f5"]);
    harness.setKeys("codex.reconnect", []);
    let shown = text(harness.panel);
    assert.match(shown, /密度/);
    assert.match(shown, /f5/);
    assert.match(shown, /重新连接/);
    assert.match(shown, /未绑定/);

    // Live: a `/reload-keys` without rebuilding the panel must show the new key.
    harness.setKeys("codex.density-cycle", ["alt+d"]);
    shown = text(harness.panel);
    assert.match(shown, /alt\+d/);
    assert.doesNotMatch(shown, /f5/);
  });

  it("badges the current context group with 当前 and orders it first", () => {
    const editor = text(makePanel().panel);
    const cardMode = text(makePanel({ cardMode: true }).panel);
    assert.match(editor, /全局与搜索[^\n]*当前/);
    assert.match(cardMode, /卡片选择态[^\n]*当前/);
    // The current group is the first heading after the tabs.
    const firstHeading = (shown: string): string =>
      shown.split("\n").find((line) => /全局与搜索|卡片选择态/.test(line)) ?? "";
    assert.match(firstHeading(editor), /全局与搜索/);
    assert.match(firstHeading(cardMode), /卡片选择态/);
  });

  it("lists every group of the keys section", () => {
    // A tall screen fits the whole section in one window; scrolling is covered below.
    const shown = text(makePanel({ screenRows: 200 }).panel);
    for (const title of [
      "全局与搜索",
      "时间线视口与 Prompt 跳转",
      "卡片选择态",
      "审批与请求弹窗",
      "内置编辑键",
    ]) {
      assert.match(shown, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), title);
    }
  });

  it("marks a stripped action [配置冲突] and an override [覆盖编辑键]", () => {
    const shown = text(makePanel({ conflicted: ["codex.help-open"], editorOverrides: ["codex.density-cycle"] }).panel);
    assert.match(shown, /配置冲突/);
    assert.match(shown, /覆盖编辑键/);
  });

  it("switches to the commands section with Tab and back with Shift+Tab", () => {
    const { panel } = makePanel();
    assert.match(text(panel), /快捷键与命令/);
    press(panel, "\t");
    const commands = text(panel);
    assert.match(commands, /\/model/);
    assert.match(commands, /\[modelId\]/, "the argument hint column");
    assert.match(commands, /别名，同 \/quit|\(\/exit\)/, "aliases are noted");
    assert.match(commands, /提示：从菜单选中命令后/, "the fixed dim hint line");

    press(panel, "\x1b[Z");
    assert.match(text(panel), /密度/);
  });

  it("also switches sections with the arrow keys", () => {
    const { panel } = makePanel();
    press(panel, "\x1b[C");
    assert.match(text(panel), /\/model/);
    press(panel, "\x1b[D");
    assert.match(text(panel), /密度/);
  });
});

describe("help panel filter", () => {
  it("filters the keys section by action name and description, case-insensitively", () => {
    const { panel } = makePanel();
    for (const char of "density") press(panel, char);
    const shown = text(panel);
    assert.match(shown, /密度/);
    assert.doesNotMatch(shown, /重新连接/);
  });

  it("matches the current key name too", () => {
    const harness = makePanel();
    harness.setKeys("codex.help-open", ["f1"]);
    for (const char of "f1") press(harness.panel, char);
    assert.match(text(harness.panel), /快捷键速查/);
    assert.doesNotMatch(text(harness.panel), /密度/);
  });

  it("filters by command name and description in the commands section", () => {
    const { panel } = makePanel();
    press(panel, "\t");
    for (const char of "model") press(panel, char);
    const shown = text(panel);
    assert.match(shown, /\/model/);
    assert.doesNotMatch(shown, /\/theme/);
  });

  it("Esc clears a non-empty filter first and only closes on the second Esc", () => {
    const harness = makePanel();
    for (const char of "f5") press(harness.panel, "f");
    assert.equal(harness.closed.count, 0);
    press(harness.panel, "\x1b");
    assert.equal(harness.closed.count, 0, "filter cleared, panel stays");
    assert.match(text(harness.panel), /重新连接/, "the full list is back");
    press(harness.panel, "\x1b");
    assert.equal(harness.closed.count, 1, "empty filter closes the panel");
  });

  it("does not close on a bare q, so q can be typed into the filter", () => {
    const harness = makePanel();
    press(harness.panel, "q");
    assert.equal(harness.closed.count, 0);
    press(harness.panel, "u");
    press(harness.panel, "i");
    press(harness.panel, "t");
    assert.match(text(harness.panel), /过滤: quit/, "the filter is 'quit'");
  });

  it("closes on Ctrl+C per the dialog rules", () => {
    const harness = makePanel();
    press(harness.panel, "\x03");
    assert.equal(harness.closed.count, 1);
  });

  it("backspace removes the last filter character", () => {
    const harness = makePanel();
    harness.setKeys("codex.density-cycle", ["f5"]);
    for (const char of "f5x") press(harness.panel, char);
    press(harness.panel, "\x7f");
    assert.match(text(harness.panel), /密度/, "f5 matches again");
  });
});

describe("help panel scrolling and mouse", () => {
  it("scrolls the list with arrows and page keys while the filter is focused", () => {
    const { panel } = makePanel({ screenRows: 20 });
    const first = text(panel);
    press(panel, "\x1b[B");
    const afterDown = text(panel);
    assert.notEqual(first, afterDown, "down scrolls the list");
    press(panel, "\x1b[6~");
    press(panel, "\x1b[H");
    assert.equal(text(panel), first, "Home returns to the first row");
    press(panel, "\x1b[F");
    assert.notEqual(text(panel), first, "End jumps to the last row");
  });

  it("closes when the top-right [关闭] button is clicked", () => {
    const harness = makePanel();
    const lines = harness.panel.render(96).map((line) => stripTerminalSequences(line));
    const row = lines.findIndex((line) => line.includes("[关闭]"));
    assert.ok(row >= 0, "the close button is rendered");
    const column = columnOf(lines[row] ?? "", "[关闭]");
    click(harness.panel, column + 1, row);
    assert.equal(harness.closed.count, 1);
  });

  it("switches sections by clicking a tab", () => {
    const harness = makePanel();
    const lines = harness.panel.render(96).map((line) => stripTerminalSequences(line));
    const row = lines.findIndex((line) => line.includes("[/ 命令]"));
    const column = columnOf(lines[row] ?? "", "[/ 命令]");
    click(harness.panel, column + 1, row);
    assert.match(text(harness.panel), /\/model/);
  });

  it("ignores a click on empty space", () => {
    const harness = makePanel();
    click(harness.panel, 3, 5);
    assert.equal(harness.closed.count, 0);
  });
});