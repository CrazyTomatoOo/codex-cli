import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";
import { ReasoningCard, ReasoningSummaryModel } from "../src/ui/cards/reasoning.js";

function makeCard(density: "compact" | "standard" | "verbose" = "standard"): {
  card: ReasoningCard;
  context: CardContext;
  model: ReasoningSummaryModel;
} {
  const context = createCardContext({ density });
  const card = new ReasoningCard({ id: "reason-1", context });
  return { card, context, model: card.summary };
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));
const bodyRows = (card: ReasoningCard, width = 80): string[] => plain(card.render(width)).slice(1).map((line) => line.slice(2).trimEnd());

function clickTitle(): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 3,
    y: 0,
    screenX: 3,
    screenY: 0,
    width: 80,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

describe("ReasoningSummaryModel segmentation", () => {
  it("sorts segments by summaryIndex even when deltas arrive before partAdded", () => {
    const model = new ReasoningSummaryModel();
    model.textDelta(1, "第二段");
    model.partAdded(1);
    model.partAdded(0);
    model.textDelta(0, "第一段");

    assert.deepEqual(model.segments(), [
      { index: 0, text: "第一段" },
      { index: 1, text: "第二段" },
    ]);
    assert.equal(model.count, 2);
  });

  it("does not clear a segment when summaryPartAdded arrives after its delta", () => {
    const model = new ReasoningSummaryModel();
    model.partAdded(0);
    model.textDelta(0, "kept");
    model.partAdded(0);

    assert.deepEqual(model.segments(), [{ index: 0, text: "kept" }]);
  });

  it("appends deltas per index independently", () => {
    const model = new ReasoningSummaryModel();
    for (const [index, delta] of [[0, "a"], [1, "b"], [0, "c"], [1, "d"]] as const) {
      model.partAdded(index);
      model.textDelta(index, delta);
    }

    assert.deepEqual(model.segments(), [
      { index: 0, text: "ac" },
      { index: 1, text: "bd" },
    ]);
  });

  it("accepts the authoritative summary array from item/completed", () => {
    const model = new ReasoningSummaryModel();
    model.textDelta(0, "streamed");
    model.setSummary(["one", "two", "three"]);

    assert.deepEqual(model.segments(), [
      { index: 0, text: "one" },
      { index: 1, text: "two" },
      { index: 2, text: "three" },
    ]);
    assert.equal(model.count, 3);
  });

  it("keeps raw reasoning separate from the summaries", () => {
    const model = new ReasoningSummaryModel();
    model.rawDelta("raw ");
    model.rawDelta("text");
    assert.equal(model.rawText, "raw text");

    model.setRaw(["line 1", "line 2"]);
    assert.equal(model.rawText, "line 1\nline 2");
  });

  it("takes the first non-empty summary for the compact line", () => {
    const model = new ReasoningSummaryModel();
    model.setSummary(["", "first sentence here", "second"]);
    assert.equal(model.firstText(), "first sentence here");
  });
});

describe("ReasoningCard quote block", () => {
  it("is a left-quote block, not a framed card, with the segment count header", () => {
    const { card } = makeCard();
    card.partAdded(0);
    card.summaryDelta(0, "第一段摘要");
    card.partAdded(1);
    card.summaryDelta(1, "第二段摘要");

    const lines = plain(card.render(80));
    assert.equal(lines.every((line) => line.startsWith("│")), true, "every line carries the quote bar");
    assert.equal(lines.join("").includes("╭"), false);
    assert.match(lines[0] ?? "", /思考过程 · 2 段/);
    assert.match(lines[0] ?? "", /收起/);
    assert.match(lines.join("\n"), /第一段摘要/);
    assert.match(lines.join("\n"), /第二段摘要/);
  });

  it("shows all summaries in standard density, separated by one blank quote line", () => {
    const { card } = makeCard("standard");
    card.setSummary(["one", "two"]);

    const rows = bodyRows(card);
    assert.deepEqual(rows, ["one", "", "two"]);
  });

  it("collapses to one 40-character first summary line in compact density", () => {
    const { card } = makeCard("compact");
    card.setSummary(["x".repeat(50), "second"]);

    const rows = bodyRows(card);
    assert.equal(rows.length, 1);
    assert.equal(rows[0], `${"x".repeat(40)}…`);
    assert.match(plain(card.render(80))[0] ?? "", /展开/);
  });

  it("expands on a header click even in compact density (Pin Override)", () => {
    const { card, context } = makeCard("compact");
    card.setSummary(["one", "two"]);

    card.handleMouse(clickTitle());
    assert.equal(card.isExpanded(), true);
    assert.deepEqual(bodyRows(card), ["one", "", "two"]);

    context.density = "verbose";
    assert.equal(card.isExpanded(), true, "pinned-open survives a density change");
  });

  it("appends raw reasoning under a 原始推理 label only in verbose density", () => {
    const standard = makeCard("standard");
    standard.card.setSummary(["summary"]);
    standard.card.rawDelta("hidden raw");
    assert.equal(plain(standard.card.render(80)).join("\n").includes("原始推理"), false);
    assert.equal(plain(standard.card.render(80)).join("\n").includes("hidden raw"), false);

    const verbose = makeCard("verbose");
    verbose.card.setSummary(["summary"]);
    verbose.card.rawDelta("visible raw");
    const text = plain(verbose.card.render(80)).join("\n");
    assert.match(text, /原始推理/);
    assert.match(text, /visible raw/);
  });

  it("updates in place as deltas arrive and returns a fresh cache each time", () => {
    const { card } = makeCard();
    card.partAdded(0);
    const before = card.render(80);
    card.summaryDelta(0, "delta");
    assert.notEqual(card.render(80), before);

    const header = plain(card.render(80))[0] ?? "";
    assert.match(header, /思考过程 · 1 段/);
  });
});

describe("ReasoningCard text sources and width", () => {
  it("exports summaries and raw reasoning as plain text", () => {
    const { card } = makeCard("verbose");
    card.setSummary(["one", "two"]);
    card.rawDelta("raw");

    assert.match(card.plainText(), /one\n\ntwo/);
    assert.match(card.plainText(), /原始推理\nraw/);

    const document = card.fullViewDocument();
    assert.ok(document);
    assert.deepEqual(document.lines(), ["one", "", "two", "", "原始推理", "raw"]);
  });

  it("stays within the width at every size with wide CJK content", () => {
    const { card } = makeCard("verbose");
    card.setSummary(["中文摘要内容".repeat(12), "第二段"]);
    card.rawDelta("原始推理内容".repeat(20));

    for (let width = 1; width <= 64; width++) {
      for (const line of card.render(width)) {
        assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
      }
    }
  });
});