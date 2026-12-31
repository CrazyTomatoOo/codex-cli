import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { createCardContext, type CardContext, type FullViewDocument } from "../src/ui/cards/base-card.js";
import { MermaidCard } from "../src/ui/cards/mermaid.js";

const FLOWCHART = "flowchart LR\n  A[甲节点] --> B[乙节点]\n";
const SEQUENCE =
  "sequenceDiagram\n  participant 甲 as 用户甲\n  participant 乙 as 服务乙\n  甲->>乙: 你好\n  乙-->>甲: 收到\n";
const STATE = "stateDiagram-v2\n  [*] --> 空闲\n  空闲 --> 运行: 启动\n  运行 --> 空闲: 停止\n";
const GANTT = "gantt\n  title 项目\n  section 阶段\n  任务 :a1, 2024-01-01, 30d\n";
const PARTIAL = "flowchart TD\n  A[Start --> B\n";
const TALL =
  "sequenceDiagram\n  participant 甲 as 用户甲\n  participant 乙 as 服务乙\n" +
  Array.from({ length: 10 }, (_, index) => `  甲->>乙: 请求${String(index)}\n  乙-->>甲: 响应${String(index)}`).join("\n") +
  "\n";
const MID =
  "flowchart LR\n" +
  Array.from({ length: 4 }, (_, index) => `  M${String(index)}[标签${String(index)}] --> M${String(index + 1)}[标签${String(index + 1)}]`).join("\n") +
  "\n";
const WIDE =
  "flowchart LR\n" +
  Array.from({ length: 14 }, (_, index) => `  N${String(index)}[节点标签${String(index)}] --> N${String(index + 1)}[节点标签${String(index + 1)}]`).join("\n") +
  "\n";

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

function makeCard(
  source: string,
  options: { density?: "compact" | "standard" | "verbose"; width?: number; cardStyle?: "framed" | "rail" } = {},
): { card: MermaidCard; context: CardContext } {
  const context = createCardContext({
    density: options.density ?? "standard",
    cardStyle: options.cardStyle ?? "framed",
  });
  const card = new MermaidCard({ id: "mermaid-1", context, source });
  return { card, context };
}

describe("MermaidCard inline rendering", () => {
  it("inlines a flowchart that fits the standard budget, with its CJK labels inside the card frame", () => {
    const { card } = makeCard(FLOWCHART);
    const lines = card.render(100);
    const text = plain(lines).join("\n");

    assert.match(text, /◇ Mermaid · 流程图/, "the header names the diagram type");
    assert.match(text, /甲节点/);
    assert.match(text, /乙节点/);
    assert.match(plain(lines)[0] ?? "", /^╭─ /);
    assert.match(plain(lines).at(-1) ?? "", /^╰─+╯$/);

    for (const line of lines) assert.equal(visibleWidth(line), 100, `padded: ${JSON.stringify(stripTerminalSequences(line))}`);
  });
});
describe("MermaidCard diagram families", () => {
  it("inlines a sequence diagram with CJK participants and messages", () => {
    const { card } = makeCard(SEQUENCE);
    const lines = card.render(100);
    const text = plain(lines).join("\n");

    assert.match(text, /◇ Mermaid · 时序图/);
    assert.match(text, /用户甲/);
    assert.match(text, /服务乙/);
    assert.match(text, /你好/);
    assert.match(text, /收到/);
    assert.match(text, /21×13/);
  });

  it("inlines a state diagram with CJK states and transition labels", () => {
    const { card } = makeCard(STATE);
    const text = plain(card.render(100)).join("\n");

    assert.match(text, /◇ Mermaid · 状态图/);
    assert.match(text, /空闲/);
    assert.match(text, /运行/);
    assert.match(text, /启动/);
  });
});

describe("MermaidCard inline budget", () => {
  it("folds a diagram wider than 120 columns into the three-line summary", () => {
    const { card } = makeCard(WIDE);
    const lines = card.render(140);
    const text = plain(lines).join("\n");

    assert.match(text, /◇ 流程图 · 整图 256 列 × 3 行/, "names the type and the real width x height");
    assert.match(text, /内嵌预算 120 列（硬顶 120）/, "states the budget actually applied");
    assert.match(text, /超宽 256 > 120 列/);
    assert.match(text, /放大 查看整图/);
    assert.match(text, /点击卡片切源码/);
    assert.equal(/[┌└]/.test(text), false, "no truncated half-diagram is drawn inline");
    for (const line of lines) assert.equal(visibleWidth(line), 140);
  });

  it("folds when the window narrows below the diagram width", () => {
    const { card } = makeCard(MID);
    assert.match(plain(card.render(100)).join("\n"), /标签0/);

    const narrowed = plain(card.render(60)).join("\n");
    assert.match(narrowed, /内嵌预算 56 列（硬顶 120）/);
    assert.match(narrowed, /超宽 61 > 56 列/);
    assert.equal(/[┌└]/.test(narrowed), false);
  });

  it("always shows the three-line summary in compact density, even when the diagram fits", () => {
    const { card } = makeCard(FLOWCHART, { density: "compact" });
    const lines = card.render(100);
    const text = plain(lines).join("\n");

    assert.match(text, /◇ 流程图 · 整图 24 列 × 3 行/);
    assert.match(text, /紧凑档仅摘要/);
    assert.match(text, /放大 查看整图/);
    assert.equal(/[┌└]/.test(text), false);

    const bodyRows = plain(lines).slice(1, -1);
    assert.equal(bodyRows.length, 3, "the summary is exactly three rows");
  });

  it("keeps a diagram taller than 26 rows folded while the zoom document holds every row", () => {
    const { card } = makeCard(TALL);
    const text = plain(card.render(100)).join("\n");

    assert.match(text, /整图 21 列 × 67 行/);
    assert.match(text, /超高 67 > 26 行/);
    assert.equal(/[┌└]/.test(text), false, "no partially drawn diagram inline");

    const document = card.fullViewDocument();
    assert.ok(document);
    assert.equal(document.lines().length, 67);
    assert.match(document.lines().join("\n"), /用户甲/);
  });
});

describe("MermaidCard fallbacks", () => {
  it("falls back to an amber notice and the source preview for an unsupported gantt", () => {
    const { card } = makeCard(GANTT);
    const text = plain(card.render(100)).join("\n");

    assert.match(plain(card.render(100))[0] ?? "", /◇ Mermaid · gantt（不支持）/);
    assert.match(text, /⚠ 渲染器不支持 mermaid 的 gantt 类型/);
    assert.match(text, /task :a1|任务/, "the source is previewed");
    assert.equal(/[┌└]/.test(text), false);
  });

  it("keeps compact to three rows for a source with no art", () => {
    const { card } = makeCard(GANTT, { density: "compact" });
    const lines = card.render(100);
    const bodyRows = plain(lines).slice(1, -1);
    assert.equal(bodyRows.length, 3);
    assert.match(bodyRows.join("\n"), /源码 4 行/);
    assert.match(bodyRows.join("\n"), /⚠/);
  });

  it("draws a partially parseable diagram and appends one amber warning line", () => {
    const { card } = makeCard(PARTIAL);
    const text = plain(card.render(100)).join("\n");
    const rows = plain(card.render(100));

    assert.match(text, /┌/);
    assert.match(rows.join("\n"), /⚠ .*closing/);
    const warningRows = rows.filter((row) => row.includes("⚠"));
    assert.equal(warningRows.length, 1);
    assert.equal(warningRows[0]?.includes("等"), false, "a single warning carries no count");
  });

  it("summarises several warnings as the first one plus a count", () => {
    const multiline = "stateDiagram-v2\n  [*] --> 空闲\n  garbage line\n  more garbage\n";
    const { card } = makeCard(multiline);
    const text = plain(card.render(100)).join("\n");
    assert.match(text, /⚠ /);
    assert.match(text, /等 2 条/, "first warning plus the count");
  });

  it("keeps the warning line on a folded card too", () => {
    const folded = `${WIDE}  bogus statement\n`;
    const { card } = makeCard(folded);
    const text = plain(card.render(140)).join("\n");
    assert.match(text, /内嵌预算 120 列/);
    assert.match(text, /⚠ dropped, expected a link/, "warnings do not suppress the folded card");
  });
});

describe("MermaidCard full-view contract", () => {
  it("exposes the untruncated diagram lines to the zoom overlay, beyond the inline cap", () => {
    const { card } = makeCard(WIDE);
    const inline = plain(card.render(140)).join("\n");
    assert.match(inline, /内嵌预算 120 列/, "the inline view folds");

    const document = card.fullViewDocument();
    assert.ok(document);
    assert.equal(document.variant, "mermaid");
    assert.equal(document.plainText(), WIDE, "the source is the copy/search text");
    const widths = document.lines().map((line) => visibleWidth(line));
    assert.equal(Math.max(...widths), 256, "the overlay still gets the full-width drawing");
  });

  it("returns the original Mermaid source for search and plain-text copy", () => {
    const { card } = makeCard(FLOWCHART);
    assert.equal(card.plainText(), FLOWCHART);
    assert.equal(card.getSearchableText(), FLOWCHART);

    const document = card.fullViewDocument();
    assert.equal(document?.plainText(), FLOWCHART);
  });

  it("hides nothing from the document when the source has no art", () => {
    const { card } = makeCard(GANTT);
    const document = card.fullViewDocument();
    assert.equal(document?.lines().join("\n"), GANTT.trimEnd());
  });
});

describe("MermaidCard source view", () => {
  it("toggles between the diagram and an indented, width-safe source view", () => {
    const { card } = makeCard(FLOWCHART);
    assert.match(plain(card.render(100)).join("\n"), /甲节点/);

    card.toggleSourceView();
    const source = card.render(100);
    const text = plain(source).join("\n");
    assert.equal(card.isSourceView(), true);
    assert.match(text, /│ +flowchart LR/);
    assert.match(text, /│ +A\[甲节点\]/);
    assert.equal(/[┌└]/.test(text), false, "the diagram is replaced, not stacked");
    for (const line of source) assert.equal(visibleWidth(line), 100);

    card.toggleSourceView();
    assert.match(plain(card.render(100)).join("\n"), /甲节点/);
  });

  it("switches the view from a body click and keeps long source rows inside the width", () => {
    const longComment = `${"%% "}${"很长的注释".repeat(40)}\n`;
    const { card } = makeCard(`flowchart LR\n  A[起] --> B[止]\n${longComment}`);
    const click: TuiMouseEvent = {
      type: "click",
      button: "left",
      x: 3,
      y: 2,
      screenX: 3,
      screenY: 2,
      width: 40,
      height: 12,
      shift: false,
      alt: false,
      ctrl: false,
    };
    assert.equal(card.handleMouse(click)?.handled, true);
    assert.equal(card.isSourceView(), true);

    const rows = card.render(40);
    for (const row of rows) assert.equal(visibleWidth(row), 40, JSON.stringify(stripTerminalSequences(row)));
  });

  it("caps the source preview instead of growing without bound", () => {
    const huge = ["flowchart TD", ...Array.from({ length: 60 }, (_, index) => `  N${String(index)}[节点${String(index)}]`), ""].join("\n");
    const { card } = makeCard(huge);
    card.toggleSourceView();
    const rows = plain(card.render(100)).slice(1, -1);

    assert.equal(rows.length, 27, "26 source rows plus the 'rest in the zoom overlay' line");
    assert.match(rows[0] ?? "", /flowchart TD/);
    assert.match(rows.at(-1) ?? "", /其余 35 行在放大窗口查看/);
  });
});

describe("MermaidCard chrome and interaction", () => {
  it("renders through the rail card style", () => {
    const { card } = makeCard(FLOWCHART, { cardStyle: "rail" });
    const lines = plain(card.render(100));
    assert.match(lines.join("\n"), /甲节点/);
    assert.equal(lines[0]?.includes("┃"), true);
    assert.equal(lines.join("\n").includes("╭"), false);
  });

  it("honours the pin override over the density default", () => {
    const { card, context } = makeCard(FLOWCHART);
    assert.match(plain(card.render(100)).join("\n"), /甲节点/);

    context.pins.set("mermaid-1", "pinned-closed");
    assert.equal(card.isExpanded(), false);
    assert.match(plain(card.render(100)).join("\n"), /内嵌预算/);

    context.pins.set("mermaid-1", "pinned-open");
    assert.equal(card.isExpanded(), true);
    assert.match(plain(card.render(100)).join("\n"), /甲节点/);
  });

  it("routes a header click to the zoom overlay and a header click elsewhere to the pin", () => {
    const opened: FullViewDocument[] = [];
    const context = createCardContext({ openFullView: (document) => { opened.push(document); } });
    const card = new MermaidCard({ id: "mermaid-1", context, source: FLOWCHART });

    const headerClick = (x: number): TuiMouseEvent => ({
      type: "click",
      button: "left",
      x,
      y: 0,
      screenX: x,
      screenY: 0,
      width: 100,
      height: 12,
      shift: false,
      alt: false,
      ctrl: false,
    });

    const header = stripTerminalSequences(card.render(100)[0] ?? "");
    assert.equal(card.handleMouse(headerClick(0))?.handled, true);
    assert.equal(opened.length, 0, "a left-side header click toggles the pin");
    assert.equal(card.isExpanded(), false);

    // Header buttons own their own columns; click the [放大] label itself.
    card.handleMouse(headerClick(visibleWidth(header.slice(0, header.indexOf("放大")))));
    assert.equal(opened[0]?.variant, "mermaid");
    assert.equal(opened[0]?.title, "Mermaid · 流程图");
  });

  it("keeps the render cache identity on an unchanged width", () => {
    const { card } = makeCard(FLOWCHART);
    assert.equal(card.render(100), card.render(100));
    assert.notEqual(card.render(100), card.render(80));
  });

  it("recolours the drawing when the theme switches", () => {
    let hex = BUILTIN_PALETTES.tokyo;
    const theme = createTheme(() => hex, () => "live");
    const context = createCardContext({ theme });
    const card = new MermaidCard({ id: "mermaid-1", context, source: FLOWCHART });

    assert.ok(card.render(100).join("\n").includes("\x1b[38;2;47;53;74m"), "tokyo border");

    hex = BUILTIN_PALETTES.ocean;
    context.themeVersion += 1;
    const ocean = card.render(100).join("\n");
    assert.ok(ocean.includes("\x1b[38;2;30;58;79m"), "ocean border");
    assert.equal(ocean.includes("\x1b[38;2;47;53;74m"), false);
  });
});
