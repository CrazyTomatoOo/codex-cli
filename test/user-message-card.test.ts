import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";

import { UserMessageCard } from "../src/ui/cards/user-message.js";
import { OSC133_PROMPT_START } from "../src/render/styles.js";

const text = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line).trimEnd());

describe("UserMessageCard", () => {
  it("renders a bold role line behind an accent bar, with the body in the remaining width", () => {
    const card = new UserMessageCard("explain the failing test");
    const lines = text(card.render(40));

    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.startsWith("▎ "), true, "a bar prefixes every line");
    assert.match(lines[0] ?? "", /You/);
    assert.equal(lines[1]?.startsWith("▎ "), true);
    assert.equal(lines[1]?.slice(2), "explain the failing test");
  });

  it("uses the bold role line and leaves the body unstyled", () => {
    const raw = new UserMessageCard("hello").render(40);

    assert.match(raw[0] ?? "", /\x1b\[1m/, "the role label is bold");
    assert.equal(stripTerminalSequences(raw[1] ?? "").trimEnd(), "▎ hello");
  });

  it("puts the OSC 133 prompt-start marker at the very first byte of line 0", () => {
    const lines = new UserMessageCard("jump target").render(40);

    assert.equal(lines[0]?.startsWith(OSC133_PROMPT_START), true);
    assert.equal(lines[1]?.startsWith(OSC133_PROMPT_START), false, "only the first line is a prompt anchor");
    assert.equal(visibleWidth(lines[0] ?? ""), 40, "the zero-width marker does not change the width");
  });

  it("word-wraps a long body without exceeding the width", () => {
    const card = new UserMessageCard("a".repeat(100) + " tail");
    const lines = card.render(20);

    assert.ok(lines.length > 2);
    for (const line of lines) assert.ok(visibleWidth(line) <= 20, `width ${visibleWidth(line)} <= 20`);
  });

  it("keeps wide CJK text inside the width budget", () => {
    const card = new UserMessageCard("中文测试".repeat(6));
    const lines = card.render(15);

    for (const line of lines) assert.ok(visibleWidth(line) <= 15, `width ${visibleWidth(line)} <= 15`);
  });

  it("preserves explicit line breaks and blank lines", () => {
    const card = new UserMessageCard("first\n\nsecond");
    const lines = text(card.render(30));

    assert.deepEqual(lines, ["▎ You", "▎ first", "▎", "▎ second"]);
  });

  it("returns the same array for an unchanged width (component caching invariant)", () => {
    const card = new UserMessageCard("cached");
    const first = card.render(30);
    const second = card.render(30);

    assert.equal(first, second);
  });

  it("pads every line to the full width", () => {
    const card = new UserMessageCard("hi");
    for (const line of card.render(20)) assert.equal(visibleWidth(line), 20);
  });

  it("degrades gracefully at absurdly small widths", () => {
    const card = new UserMessageCard("hello");
    for (const width of [1, 2, 3]) {
      const lines = card.render(width);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${width}: ${visibleWidth(line)}`);
    }
  });
});