import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { createHighlightCode } from "../src/render/highlight.js";
import { ThemeManager } from "../src/render/theme-manager.js";
import { UserMessageCard } from "../src/ui/cards/user-message.js";
import { OSC133_PROMPT_START } from "../src/render/styles.js";
import { visibleWidth } from "@earendil-works/pi-tui";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

describe("highlight.js → ANSI", () => {
  it("highlights a known language with theme colours and no HTML left behind", () => {
    const highlight = createHighlightCode(theme);
    const lines = highlight("const answer: number = 42;", "typescript");
    const rendered = lines.join("\n");

    assert.equal(lines.length, 1);
    assert.match(rendered, /\x1b\[38;2;/, "syntax tokens carry truecolor codes");
    assert.equal(rendered.includes("<span"), false);
    assert.equal(stripTerminalSequences(rendered), "const answer: number = 42;");
  });

  it("returns one plain line per source line for an unknown language", () => {
    const highlight = createHighlightCode(theme);
    const lines = highlight("one\n<two>\nthree", "not-a-language");

    assert.deepEqual(plain(lines), ["one", "<two>", "three"]);
  });

  it("decodes HTML entities so operators and generics survive", () => {
    const highlight = createHighlightCode(theme);
    const code = "if (a < b && c > d) { return a & b; }";
    const lines = highlight(code, "javascript");

    assert.equal(stripTerminalSequences(lines.join("\n")), code);
  });

  it("keeps multiline code line-aligned", () => {
    const highlight = createHighlightCode(theme);
    const code = "const a = 1;\nconst b = 2;\n";
    const lines = highlight(code, "typescript");

    assert.equal(lines.length, 3);
    assert.deepEqual(plain(lines), ["const a = 1;", "const b = 2;", ""]);
  });

  it("re-reads the live theme so a theme switch recolours code", () => {
    const manager = new ThemeManager({ theme: "tokyo", themes: {} });
    const highlight = createHighlightCode(manager.theme);
    const before = highlight("const x = 1;", "typescript").join("");

    manager.setTheme("graphite");
    const after = highlight("const x = 1;", "typescript").join("");

    assert.notEqual(after, before);
    assert.match(after, /38;2;217;119;87|38;2;168;190;129/, "graphite palette applied");
  });
});

describe("Markdown highlightCode hook", () => {
  it("uses highlight.js through the Markdown theme hook", () => {
    const manager = new ThemeManager({ theme: "tokyo", themes: {} });
    const markdownTheme = manager.markdownTheme({ highlightCode: createHighlightCode(manager.theme) });
    const markdown = new Markdown("```ts\nconst answer = 42;\n```", 0, 0, markdownTheme);
    const rendered = markdown.render(60).join("\n");

    assert.match(rendered, /\x1b\[38;2;/, "the fenced code block is highlighted");
    assert.equal(stripTerminalSequences(rendered).includes("const answer = 42;"), true);
  });
});

describe("UserMessageCard interjection badge", () => {
  it("adds an accent 插话 badge without moving the OSC 133 marker", () => {
    const card = new UserMessageCard("steer this", { badge: "插话" });
    const lines = card.render(40);

    assert.equal(lines[0]?.startsWith(OSC133_PROMPT_START), true, "OSC 133 stays at byte 0");
    assert.match(stripTerminalSequences(lines[0] ?? ""), /You {2}插话/);
    assert.match(lines[0] ?? "", /38;2;122;162;247/, "badge uses the accent");
    assert.equal(visibleWidth(lines[0] ?? ""), 40);
  });

  it("keeps the default role line when no badge is requested", () => {
    const card = new UserMessageCard("plain");
    assert.doesNotMatch(stripTerminalSequences(card.render(40)[0] ?? ""), /插话/);
  });

  it("stays within the width with a badge", () => {
    const card = new UserMessageCard("中文插话内容".repeat(6), { badge: "插话" });
    for (const width of [5, 10, 20, 40]) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= width);
    }
  });
});