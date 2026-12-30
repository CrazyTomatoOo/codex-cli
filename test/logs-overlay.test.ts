import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { LogsOverlay } from "../src/ui/overlays/logs.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

const PATH = "/Users/tester/.codex/tui-logs/app-server-2026-01-01.log";

function makeOverlay(overrides: { lines?: readonly string[]; onClose?: () => void } = {}): {
  overlay: LogsOverlay;
  copied: string[];
  opened: string[];
  closed: { count: number };
} {
  const copied: string[] = [];
  const opened: string[] = [];
  const closed = { count: 0 };
  const overlay = new LogsOverlay({
    path: PATH,
    lines: overrides.lines ?? ["line 1", "line 2"],
    theme,
    copyPath: (path) => copied.push(path),
    openPath: (path) => opened.push(path),
    onClose: overrides.onClose ?? (() => {
      closed.count += 1;
    }),
  });
  return { overlay, copied, opened, closed };
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

describe("LogsOverlay", () => {
  it("renders the absolute log path and the tail lines in a framed box", () => {
    const { overlay } = makeOverlay({ lines: ["warn: something", "error: boom"] });
    const lines = overlay.render(80);
    for (const line of lines) assert.equal(visibleWidth(line), 80);
    const text = plain(lines).join("\n");
    assert.match(text, /^╭─ 日志/);
    assert.match(text, new RegExp(PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(text, /warn: something/);
    assert.match(text, /error: boom/);
    assert.match(text, /c 复制路径/);
    assert.match(text, /Esc\/q 关闭/);
  });

  it("shows a placeholder when the log has no lines yet", () => {
    const { overlay } = makeOverlay({ lines: [] });
    assert.match(plain(overlay.render(80)).join("\n"), /日志为空/);
  });

  it("copies the path on c and opens it externally on o, without closing", () => {
    const harness = makeOverlay();
    harness.overlay.handleInput("c");
    harness.overlay.handleInput("o");
    assert.deepEqual(harness.copied, [PATH]);
    assert.deepEqual(harness.opened, [PATH]);
    assert.equal(harness.closed.count, 0);
  });

  it("closes on Esc and on q", () => {
    const escape = makeOverlay();
    escape.overlay.handleInput("\x1b");
    assert.equal(escape.closed.count, 1);

    const q = makeOverlay();
    q.overlay.handleInput("q");
    assert.equal(q.closed.count, 1);
  });

  it("captures viewport input so page keys never scroll the timeline behind it", () => {
    const { overlay } = makeOverlay();
    assert.equal(overlay.capturesViewportInput, true);
  });
});