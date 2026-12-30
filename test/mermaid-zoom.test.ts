import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { FullViewDocument } from "../src/ui/cards/base-card.js";
import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { MermaidZoomOverlay } from "../src/ui/overlays/mermaid-zoom.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

function document(lines: readonly string[], source: string, title = "Mermaid · 流程图"): FullViewDocument {
  return {
    title,
    variant: "mermaid",
    lines: () => lines,
    plainText: () => source,
  };
}

function makeOverlay(options: {
  lines: readonly string[];
  source?: string;
  height?: number;
  onClose?: () => void;
}): MermaidZoomOverlay {
  return new MermaidZoomOverlay({
    document: document(options.lines, options.source ?? "flowchart LR\n  A --> B\n"),
    theme,
    height: options.height ?? 20,
    ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
  });
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

const wideDiagram = (): string[] =>
  Array.from({ length: 40 }, (_, row) =>
    Array.from({ length: 40 }, (_, column) => `R${String(row)}C${String(column)}`).join(" "),
  );

describe("MermaidZoomOverlay chrome", () => {
  it("captures viewport input and renders a self-sliced bordered reader of the requested height", () => {
    const overlay = makeOverlay({ lines: Array.from({ length: 100 }, (_, index) => `line ${String(index)}`), height: 20 });
    assert.equal(overlay.capturesViewportInput, true);

    const lines = overlay.render(84);
    assert.equal(lines.length, 20);
    for (const line of lines) assert.equal(visibleWidth(line), 84);

    const text = plain(lines);
    assert.match(text[0] ?? "", /^╭─ 放大 · Mermaid · 流程图/);
    assert.match(text[0] ?? "", /╮$/);
    assert.match(text.at(-1) ?? "", /^╰─+╯$/);
    assert.match(text.join("\n"), /line 0/);
    assert.equal(text.join("\n").includes("line 99"), false, "only the viewport slice is rendered");
    assert.match(text.join("\n"), /↑↓ PgUp\/PgDn 滚动/);
    assert.match(text.join("\n"), /q\/Esc 关闭/);
  });
});
describe("MermaidZoomOverlay navigation", () => {
  it("scrolls with arrows and page keys and clamps at both ends", () => {
    const overlay = makeOverlay({ lines: Array.from({ length: 40 }, (_, index) => `line ${String(index)}`), height: 8 });
    overlay.render(60);
    assert.equal(overlay.scrollTop, 0);

    overlay.handleInput("\x1b[B");
    assert.equal(overlay.scrollTop, 1);
    assert.match(plain(overlay.render(60)).join("\n"), /line 1/);

    overlay.handleInput("\x1b[6~");
    assert.equal(overlay.scrollTop, 6, "pageDown advances by the content viewport height");

    overlay.handleInput("\x1b[5~");
    assert.equal(overlay.scrollTop, 1);

    for (let index = 0; index < 5; index++) overlay.handleInput("\x1b[5~");
    assert.equal(overlay.scrollTop, 0, "pageUp clamps at the top");

    for (let index = 0; index < 60; index++) overlay.handleInput("\x1b[B");
    const maxScroll = 40 - 5;
    assert.equal(overlay.scrollTop, maxScroll, "clamped at the last full page");
    assert.match(plain(overlay.render(60)).join("\n"), /line 39/);
  });

  it("pans 12 columns per press, clamps at 0 and resets with 0", () => {
    const overlay = makeOverlay({ lines: wideDiagram(), height: 6 });
    overlay.render(40);
    assert.match(plain(overlay.render(40)).join("\n"), /R0C0/);

    overlay.handleInput("\x1b[C");
    assert.equal(overlay.panColumn, 12);
    const panned = plain(overlay.render(40)).join("\n");
    assert.equal(panned.includes("R0C0"), false, "the left columns scrolled out");
    assert.match(panned, /R0C\d|R0C1/);

    overlay.handleInput("\x1b[D");
    assert.equal(overlay.panColumn, 0);
    overlay.handleInput("\x1b[D");
    assert.equal(overlay.panColumn, 0, "never negative");

    overlay.handleInput("\x1b[C");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("0");
    assert.equal(overlay.panColumn, 0);
    assert.equal(overlay.scrollTop, 0);

    for (let width = 6; width <= 80; width += 2) {
      for (const line of overlay.render(width)) assert.ok(visibleWidth(line) <= width);
    }
  });

  it("switches between the diagram and the source with m", () => {
    const source = "flowchart LR\n  A[甲] --> B[乙]\n";
    const overlay = makeOverlay({ lines: ["┌───┐", "│ 甲 │", "└───┘"], source, height: 10 });
    overlay.render(60);
    assert.equal(overlay.viewMode, "diagram");
    assert.match(plain(overlay.render(60)).join("\n"), /│ 甲 │/);

    overlay.handleInput("m");
    assert.equal(overlay.viewMode, "source");
    const sourceView = plain(overlay.render(60)).join("\n");
    assert.match(sourceView, /flowchart LR/);
    assert.match(sourceView, /A\[甲\] --> B\[乙\]/);
    assert.match(sourceView, /放大 · Mermaid · 流程图 · 源码/);
    assert.equal(sourceView.includes("│ 甲 │"), false);

    overlay.handleInput("m");
    assert.equal(overlay.viewMode, "diagram");
    assert.match(plain(overlay.render(60)).join("\n"), /│ 甲 │/);
  });

  it("closes on q and Esc", () => {
    let closes = 0;
    const overlay = makeOverlay({ lines: ["x"], onClose: () => { closes += 1; } });
    overlay.handleInput("q");
    overlay.handleInput("\x1b");
    assert.equal(closes, 2);
  });

  it("copies the original source rather than the rendered drawing", async () => {
    let copied = "";
    const overlay = new MermaidZoomOverlay({
      document: document(["┌───┐"], "flowchart LR\n  A --> B\n"),
      theme,
      height: 8,
      copyText: (text) => { copied = text; },
    });
    overlay.render(60);
    overlay.handleInput("c");
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(copied, "flowchart LR\n  A --> B\n");
  });
});

describe("MermaidZoomOverlay width safety", () => {
  it("keeps every displayed line inside the width for CJK art at any size", () => {
    const lines = ["│ 用户甲 ├───▶│ 服务乙 │", "┌────────┐ ┌────────┐", "中文很宽的节点标签".repeat(6)];
    for (let width = 1; width <= 80; width++) {
      for (const height of [1, 2, 3, 4, 6, 10]) {
        const overlay = makeOverlay({ lines, source: "sequenceDiagram\n  甲->>乙: 你好\n", height });
        const rendered = overlay.render(width);
        assert.equal(rendered.length, height, `${String(width)}x${String(height)} keeps the requested height`);
        for (const line of rendered) assert.ok(visibleWidth(line) <= width, `${String(width)}: ${JSON.stringify(stripTerminalSequences(line))}`);
      }
    }
  });

  it("stays width-safe in source mode and after panning", () => {
    const source = ["sequenceDiagram", "  甲->>乙: 你好", ...Array.from({ length: 4 }, (_, index) => `  %% 注释${String(index)}`.repeat(3)), ""].join("\n");
    const overlay = makeOverlay({ lines: wideDiagram(), source, height: 6 });
    overlay.render(60);
    overlay.handleInput("m");
    assert.equal(overlay.viewMode, "source");

    for (const width of [8, 20, 40, 60, 100]) {
      for (const line of overlay.render(width)) assert.ok(visibleWidth(line) <= width, `${String(width)}: source mode`);
    }

    overlay.handleInput("m");
    overlay.handleInput("\x1b[C");
    overlay.handleInput("\x1b[C");
    assert.equal(overlay.panColumn, 24);
    for (const width of [8, 20, 40, 60, 100]) {
      for (const line of overlay.render(width)) assert.ok(visibleWidth(line) <= width, `${String(width)}: panned`);
    }
  });

  it("shows a width hint that still names the close key on a narrow overlay", () => {
    const overlay = makeOverlay({ lines: Array.from({ length: 30 }, (_, index) => `line ${String(index)}`), height: 6 });
    const text = plain(overlay.render(28)).join("\n");
    assert.match(text, /关闭/, "the close key survives the narrowing");
    assert.match(text, /m 切换/);
  });
});
