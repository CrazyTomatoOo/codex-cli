import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AssistantMarkdownCard, type MarkdownSink } from "../src/ui/cards/assistant-markdown.js";

class RecordingMarkdown implements MarkdownSink {
  text = "";
  setTextCalls = 0;
  invalidateCalls = 0;
  renderCalls = 0;
  lastWidth = 0;

  setText(text: string): void {
    this.text = text;
    this.setTextCalls += 1;
  }

  invalidate(): void {
    this.invalidateCalls += 1;
  }

  render(width: number): readonly string[] {
    this.renderCalls += 1;
    this.lastWidth = width;
    return [`md:${this.text}`];
  }
}

function makeCard(): { card: AssistantMarkdownCard; markdown: RecordingMarkdown; renders: () => number } {
  const markdown = new RecordingMarkdown();
  let renders = 0;
  const card = new AssistantMarkdownCard({
    markdown,
    requestRender: () => {
      renders += 1;
    },
  });
  return { card, markdown, renders: () => renders };
}

describe("AssistantMarkdownCard streaming", () => {
  it("appends deltas cumulatively through setText", () => {
    const { card, markdown } = makeCard();

    card.append("Hel");
    card.append("lo, ");
    card.append("world");

    assert.equal(markdown.text, "Hello, world");
    assert.equal(markdown.setTextCalls, 3);
    assert.equal(card.text, "Hello, world");
  });

  it("never calls invalidate() while streaming", () => {
    const { card, markdown } = makeCard();

    for (let index = 0; index < 200; index++) card.append("token ");

    assert.equal(markdown.invalidateCalls, 0, "setText + requestRender only, per the component-cache invariant");
    assert.equal(markdown.setTextCalls, 200);
  });

  it("requests exactly one render per non-empty delta", () => {
    const { card, renders } = makeCard();

    card.append("a");
    card.append("");
    card.append("b");

    assert.equal(renders(), 2, "empty deltas are ignored");
  });

  it("accepts the authoritative completed text without invalidating", () => {
    const { card, markdown, renders } = makeCard();
    card.append("partial");
    const before = markdown.setTextCalls;

    card.setText("final authoritative text");

    assert.equal(markdown.text, "final authoritative text");
    assert.equal(markdown.setTextCalls, before + 1);
    assert.equal(renders(), 2);
    assert.equal(markdown.invalidateCalls, 0);
  });

  it("delegates render(width) to the Markdown component", () => {
    const { card, markdown } = makeCard();
    card.setText("body");

    const lines = card.render(42);

    assert.equal(markdown.lastWidth, 42);
    assert.deepEqual(lines, ["md:body"]);
  });
});