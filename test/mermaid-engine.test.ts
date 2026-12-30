import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { MermaidEngine, mermaidHeaderWord, mermaidKindLabel } from "../src/render/mermaid-engine.js";

const FLOWCHART = "flowchart LR\n  A[甲节点] --> B[乙节点]\n";
const SEQUENCE = "sequenceDiagram\n  participant 甲 as 用户甲\n  participant 乙 as 服务乙\n  甲->>乙: 你好\n  乙-->>甲: 收到\n";
const STATE = "stateDiagram-v2\n  [*] --> 空闲\n  空闲 --> 运行: 启动\n  运行 --> 空闲: 停止\n";

describe("MermaidEngine parsing", () => {
  it("parses flowchart, sequence and state sources and keeps their CJK labels", () => {
    const engine = new MermaidEngine();

    const flowchart = engine.parse(FLOWCHART);
    assert.equal(flowchart.kind, "flowchart");
    assert.ok(flowchart.art);
    assert.match(flowchart.art.plain.join("\n"), /甲节点/);

    const sequence = engine.parse(SEQUENCE);
    assert.equal(sequence.kind, "sequence");
    assert.match(sequence.art?.plain.join("\n") ?? "", /用户甲/);

    const state = engine.parse(STATE);
    assert.equal(state.kind, "state");
    assert.match(state.art?.plain.join("\n") ?? "", /空闲/);
  });
});
describe("MermaidEngine null and warnings", () => {
  it("reports an unsupported diagram type as a null kind with no art", () => {
    const parsed = new MermaidEngine().parse("gantt\n  title 项目\n  section 阶段\n  任务 :a1, 2024-01-01, 30d\n");
    assert.equal(parsed.kind, null);
    assert.equal(parsed.art, null);
    assert.equal(mermaidHeaderWord("gantt\n  title 项目"), "gantt");
    assert.equal(mermaidKindLabel(null, "gantt\n  title 项目"), "gantt");
  });

  it("keeps the art and its warnings when the source only partially parses", () => {
    const parsed = new MermaidEngine().parse("flowchart TD\n  A[Start --> B\n");
    assert.equal(parsed.kind, "flowchart");
    assert.ok(parsed.art, "a partial parse still draws");
    assert.match(parsed.art.plain.join("\n"), /Start --> B/);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0] ?? "", /closing/);
  });
});

const WIDE =
  "flowchart LR\n" +
  Array.from({ length: 14 }, (_, index) => `  N${String(index)}[节点标签${String(index)}] --> N${String(index + 1)}[节点标签${String(index + 1)}]`).join("\n") +
  "\n";

describe("MermaidEngine caching", () => {
  it("returns the same parse and ANSI line arrays while source, width and theme version hold", () => {
    const engine = new MermaidEngine();
    const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

    assert.equal(engine.parse(FLOWCHART), engine.parse(FLOWCHART));
    assert.equal(engine.diagramLines(FLOWCHART, theme, 1), engine.diagramLines(FLOWCHART, theme, 1));
    assert.equal(engine.fitLines(FLOWCHART, 40, theme, 1), engine.fitLines(FLOWCHART, 40, theme, 1));

    assert.notEqual(engine.fitLines(FLOWCHART, 40, theme, 1), engine.fitLines(FLOWCHART, 20, theme, 1));
    assert.notEqual(engine.diagramLines(FLOWCHART, theme, 1), engine.diagramLines(FLOWCHART, theme, 2));
  });
});

describe("MermaidEngine palette mapping", () => {
  it("colours the drawing from the live palette and recolours it when the theme switches", () => {
    let hex = BUILTIN_PALETTES.tokyo;
    let version = 0;
    const theme = createTheme(() => hex, () => "live");
    const engine = new MermaidEngine();

    const tokyo = engine.diagramLines(FLOWCHART, theme, version).join("\n");
    assert.ok(tokyo.includes("\x1b[38;2;47;53;74m"), "tokyo border #2f354a is the box colour");
    assert.equal(tokyo.includes("\x1b[38;2;30;58;79m"), false);

    hex = BUILTIN_PALETTES.ocean;
    version += 1;
    const ocean = engine.diagramLines(FLOWCHART, theme, version).join("\n");
    assert.ok(ocean.includes("\x1b[38;2;30;58;79m"), "ocean border #1e3a4f replaces it");
    assert.equal(ocean.includes("\x1b[38;2;47;53;74m"), false);
  });
});

describe("MermaidEngine width discipline", () => {
  it("fits every emitted line inside the requested width, including CJK and wide diagrams", () => {
    const engine = new MermaidEngine();
    const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

    const full = engine.diagramLines(WIDE, theme, 0);
    assert.ok(full.length > 0);
    assert.ok(Math.max(...full.map((line) => visibleWidth(line))) > 120);

    for (let width = 1; width <= 40; width++) {
      for (const line of engine.fitLines(WIDE, width, theme, 0)) {
        assert.ok(visibleWidth(line) <= width, `${String(width)} columns: ${JSON.stringify(stripTerminalSequences(line))}`);
      }
    }
    for (const width of [80, 120, 200]) {
      const lines = engine.fitLines(WIDE, width, theme, 0);
      assert.equal(lines.length, full.length, "clipping keeps one line per art row");
      for (const line of lines) assert.ok(visibleWidth(line) <= width);
    }
  });
});
