import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { createCardContext } from "../src/ui/cards/base-card.js";
import { splitMermaidSegments } from "../src/ui/cards/mermaid-markdown.js";
import { AssistantMarkdownCard, type MarkdownSink } from "../src/ui/cards/assistant-markdown.js";

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

/** Minimal Markdown stand-in: renders each non-empty source line as `  <line>`. */
interface FakeMarkdown extends MarkdownSink {
  readonly text: string;
  readonly setTextCalls: number;
  readonly invalidations: number;
}

function fakeMarkdown(): FakeMarkdown {
  let text = "";
  let setTextCalls = 0;
  let invalidations = 0;

  return {
    get text() {
      return text;
    },
    get setTextCalls() {
      return setTextCalls;
    },
    get invalidations() {
      return invalidations;
    },
    setText(next: string) {
      text = next;
      setTextCalls += 1;
    },
    invalidate() {
      invalidations += 1;
    },
    render(width: number) {
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => truncateToWidth(`${"  "}${line}`, width, "", true));
    },
  };
}

describe("splitMermaidSegments", () => {
  it("splits prose, a mermaid fence and the trailing prose", () => {
    const text = "先看一下流程：\n\n```mermaid\nflowchart LR\n  A[甲节点] --> B[乙节点]\n```\n\n如上所示。\n";
    const segments = splitMermaidSegments(text);

    assert.equal(segments.length, 3);
    assert.deepEqual(segments.map((segment) => segment.kind), ["markdown", "mermaid", "markdown"]);
    assert.equal(segments[1]?.kind === "mermaid" ? segments[1].source : "", "flowchart LR\n  A[甲节点] --> B[乙节点]");
    assert.match(segments[0]?.kind === "markdown" ? segments[0].text : "", /先看一下流程/);
    assert.match(segments[2]?.kind === "markdown" ? segments[2].text : "", /如上所示/);
  });

  it("keeps mermaid-looking text inside another fenced code block as prose", () => {
    const text = "```ts\nconst doc = `\n```mermaid\nflowchart LR\n```\n`;\n```\n";
    const segments = splitMermaidSegments(text);
    assert.deepEqual(segments.map((segment) => segment.kind), ["markdown"]);
  });

  it("recognises tilde fences and extra info-string words", () => {
    const segments = splitMermaidSegments("~~~mermaid title=\"架构\"\nflowchart TD\n  A --> B\n~~~\n");
    assert.deepEqual(segments.map((segment) => segment.kind), ["mermaid"]);
    assert.equal(segments[0]?.kind === "mermaid" ? segments[0].source : "", "flowchart TD\n  A --> B");
  });

  it("keeps an unterminated fence as an in-progress mermaid block while streaming", () => {
    const segments = splitMermaidSegments("看图：\n\n```mermaid\nflowchart LR\n  A[甲节点] --> B[乙节点]\n");
    assert.deepEqual(segments.map((segment) => segment.kind), ["markdown", "mermaid"]);
    assert.equal(segments[1]?.kind === "mermaid" ? segments[1].source : "", "flowchart LR\n  A[甲节点] --> B[乙节点]");
  });

  it("leaves a one-line partial fence marker as prose", () => {
    assert.deepEqual(splitMermaidSegments("```mermaid").map((segment) => segment.kind), ["mermaid"]);
    assert.deepEqual(splitMermaidSegments("```").map((segment) => segment.kind), ["markdown"]);
  });
});

describe("AssistantMarkdownCard mermaid segments", () => {
  it("renders a fenced mermaid block as a Mermaid card between the prose", () => {
    const context = createCardContext({ density: "standard" });
    const card = new AssistantMarkdownCard({
      markdown: fakeMarkdown(),
      requestRender: () => {},
      mermaid: { context, createMarkdown: fakeMarkdown, idPrefix: "agent-1" },
    });
    card.setText("先看一下流程：\n\n```mermaid\nflowchart LR\n  A[甲节点] --> B[乙节点]\n```\n\n如上所示。\n");

    const lines = card.render(100);
    const text = plain(lines).join("\n");
    assert.match(text, /先看一下流程/);
    assert.match(text, /◇ Mermaid · 流程图/);
    assert.match(text, /甲节点/);
    assert.match(text, /如上所示/);
    assert.equal(card.mermaidCards().length, 1);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 100, `line wider than the card: ${JSON.stringify(stripTerminalSequences(line))}`);
      if (line !== "") assert.equal(visibleWidth(line), 100);
    }
  });

  it("reuses one Mermaid card as the block streams instead of appending repeats", () => {
    const context = createCardContext();
    const card = new AssistantMarkdownCard({
      markdown: fakeMarkdown(),
      requestRender: () => {},
      mermaid: { context, createMarkdown: fakeMarkdown, idPrefix: "agent-1" },
    });

    card.setText("```mermaid\nflowchart LR\n  A[甲节点]");
    const first = plain(card.render(90)).join("\n");
    card.append(" --> B[乙节点]\n```\n");
    const second = plain(card.render(90)).join("\n");

    assert.equal(/◇ Mermaid/g.test(first), true);
    assert.equal((second.match(/◇ Mermaid/g) ?? []).length, 1, "one card, updated in place");
    assert.match(second, /乙节点/);
    assert.equal(card.mermaidCards().length, 1);
  });

  it("renders only prose when no mermaid option is wired", () => {
    const sink = fakeMarkdown();
    const card = new AssistantMarkdownCard({ markdown: sink, requestRender: () => {} });
    card.setText("```mermaid\nflowchart LR\n  A --> B\n```\n");
    const text = plain(card.render(80)).join("\n");
    assert.equal(text.includes("◇ Mermaid"), false);
    assert.equal(card.mermaidCards().length, 0);
  });
});