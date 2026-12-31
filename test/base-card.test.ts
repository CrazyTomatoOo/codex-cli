import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import {
  BaseCard,
  createCardContext,
  type CardContext,
  type FullViewDocument,
} from "../src/ui/cards/base-card.js";

class ProbeCard extends BaseCard {
  body: string[];
  status = "✓ 0.4s";
  footer = "";
  document: FullViewDocument | undefined;

  constructor(id: string, context: CardContext, body: string[] = ["output line"]) {
    super({ id, context, autoOpen: (density) => density !== "compact" });
    this.body = body;
  }

  protected override headerLeft(): string {
    return "命令";
  }

  protected override headerRight(): string {
    return this.status;
  }

  protected override bodyLines(): readonly string[] {
    return this.body;
  }

  protected override footerText(): string {
    return this.footer;
  }

  override fullViewDocument(): FullViewDocument | undefined {
    return this.document;
  }

  plainText(): string {
    return this.body.join("\n");
  }

  setBody(body: string[]): void {
    this.body = body;
    this.contentChanged();
  }

  toggle(): void {
    this.togglePin();
  }
}

function makeCard(body: string[] = ["out"]): { card: ProbeCard; context: CardContext } {
  const context = createCardContext();
  return { card: new ProbeCard("item-1", context, body), context };
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

const assertExactWidth = (lines: readonly string[], width: number): void => {
  for (const line of lines) assert.equal(visibleWidth(line), width, `line not padded to ${width}: ${JSON.stringify(stripTerminalSequences(line))}`);
};

function click(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 40,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("BaseCard framed chrome", () => {
  it("draws a rounded border with the title, status badge and action hints", () => {
    const { card } = makeCard();
    const lines = plain(card.render(40));

    assert.equal(lines.length, 3, "top border + 1 body row + bottom border");
    assert.equal(lines[0]?.startsWith("╭─ 命令"), true);
    assert.equal(lines[0]?.endsWith("╮"), true);
    assert.match(lines[0] ?? "", /✓ 0\.4s/);
    assert.match(lines[0] ?? "", /收起/);
    assert.equal(lines.at(-1)?.startsWith("╰"), true);
    assert.equal(lines.at(-1)?.endsWith("╯"), true);
    assertExactWidth(card.render(40), 40);
  });

  it("gives the body the width minus border and padding", () => {
    const { card } = makeCard(["abcdefghij"]);
    const lines = plain(card.render(20));

    assert.equal(lines[1], "│ abcdefghij       │");
    assert.equal(visibleWidth(lines[1] ?? ""), 20);
  });

  it("shows 全文 only when the card has a full-view source", () => {
    const { card } = makeCard();
    assert.equal(plain(card.render(40))[0]?.includes("全文"), false);

    card.document = { title: "命令输出", lines: () => ["a"], plainText: () => "a" };
    assert.equal(plain(card.render(40))[0]?.includes("全文"), true);
  });

  it("adds the selection accent and ▸ marker, and follows kind colors", () => {
    const { card, context } = makeCard();
    const normal = card.render(40)[0] ?? "";
    assert.match(normal, /38;2;47;53;74/, "default border is the low-saturation border token");

    context.selectedId = "item-1";
    const selected = card.render(40)[0] ?? "";
    assert.match(stripTerminalSequences(selected), /▸ 命令/);
    assert.match(selected, /38;2;122;162;247/, "selection uses accent");

    const errorCard = new ProbeCard("e1", createCardContext(), ["boom"]);
    errorCard.setKind("error");
    assert.match(errorCard.render(40)[0] ?? "", /38;2;247;118;142/, "failure uses red");
  });
});

describe("BaseCard rail chrome", () => {
  it("uses only the left color bar, with no top or bottom rules", () => {
    const context = createCardContext({ cardStyle: "rail" });
    const card = new ProbeCard("item-1", context, ["out"]);

    const lines = plain(card.render(40));
    assert.equal(lines.length, 2, "header + body; rail has no bottom rule");
    assert.equal(lines[0]?.startsWith(" ┃  "), true);
    assert.equal(lines[1]?.startsWith(" ┃  "), true);
    assert.equal(lines.join("").includes("╭"), false);
    assert.equal(lines.join("").includes("╰"), false);
    assertExactWidth(card.render(40), 40);
  });
});

describe("BaseCard render cache", () => {
  it("returns the same array reference while every cache key is unchanged", () => {
    const { card } = makeCard();

    assert.equal(card.render(40), card.render(40));
  });

  it("invalidates on width, content, theme, density, card style, pin and selection", () => {
    const { card, context } = makeCard();
    const base = card.render(40);

    assert.notEqual(card.render(41), base, "width");
    const afterWidth = card.render(40);
    card.setBody(["new"]);
    const afterContent = card.render(40);
    assert.notEqual(afterContent, afterWidth, "content");

    context.themeVersion += 1;
    const afterTheme = card.render(40);
    assert.notEqual(afterTheme, afterContent, "theme");

    context.density = "verbose";
    const afterDensity = card.render(40);
    assert.notEqual(afterDensity, afterTheme, "density");

    context.cardStyle = "rail";
    const afterStyle = card.render(40);
    assert.notEqual(afterStyle, afterDensity, "card style");

    card.toggle();
    const afterPin = card.render(40);
    assert.notEqual(afterPin, afterStyle, "pin state");

    context.selectedId = "item-1";
    assert.notEqual(card.render(40), afterPin, "selection");
  });

  it("returns a fresh cache after invalidate() and still caches afterwards", () => {
    const { card } = makeCard();
    const first = card.render(40);

    card.invalidate();
    const second = card.render(40);
    assert.notEqual(second, first);
    assert.equal(card.render(40), second);
  });
});

describe("BaseCard pin and selection behaviour", () => {
  it("resolves auto expansion from the density default", () => {
    const { card, context } = makeCard();

    context.density = "compact";
    assert.equal(card.isExpanded(), false);
    assert.match(stripTerminalSequences(card.render(40)[0] ?? ""), /展开/);

    context.density = "verbose";
    assert.equal(card.isExpanded(), true);
    assert.match(stripTerminalSequences(card.render(40)[0] ?? ""), /收起/);
  });

  it("keeps a manual pin across density switches and clears it on reset", () => {
    const { card, context } = makeCard();
    context.density = "compact";

    card.toggle();
    assert.equal(card.isExpanded(), true, "pinned-open survives compact");

    context.density = "verbose";
    assert.equal(card.isExpanded(), true);

    card.toggle();
    assert.equal(context.pins.get("item-1"), "pinned-closed");
    context.density = "compact";
    assert.equal(card.isExpanded(), false);

    context.pins.clearAll();
    context.density = "verbose";
    assert.equal(card.isExpanded(), true, "auto follows the new density after a reset");
  });

  it("shares pin state with a rebuilt card that carries the same stable id", () => {
    const context = createCardContext({ density: "compact" });
    const first = new ProbeCard("stable", context);
    first.toggle();

    const rebuilt = new ProbeCard("stable", context);
    assert.equal(rebuilt.isExpanded(), true);
  });
});

describe("BaseCard mouse interaction", () => {
  it("selects on any click", () => {
    const { card, context } = makeCard();
    card.render(40);

    const result = card.handleMouse(click({ y: 1 }));

    assert.deepEqual(result, { handled: true });
    assert.equal(context.selectedId, "item-1");
  });

  it("toggles the pin when the title row is clicked outside the 全文 zone", () => {
    const { card, context } = makeCard();
    context.density = "compact";
    card.document = { title: "全文", lines: () => [], plainText: () => "" };
    card.render(40);

    card.handleMouse(click({ x: 5, y: 0 }));
    assert.equal(card.isExpanded(), true);

    card.handleMouse(click({ x: 5, y: 0 }));
    assert.equal(card.isExpanded(), false);
  });

  it("copies the raw plain text from the 复制 header action without toggling the pin", () => {
    const { card, context } = makeCard(["alpha", "beta"]);
    const copied: string[] = [];
    context.copyCard = (target) => {
      copied.push(target.plainText());
    };
    const header = plain(card.render(40))[0] ?? "";
    const index = header.indexOf("复制");
    assert.ok(index >= 0, `the header shows the 复制 action: ${header}`);
    // Mouse x is a display column, so measure the prefix instead of using the char index.
    const column = visibleWidth(header.slice(0, index));

    const result = card.handleMouse(click({ x: column, y: 0 }));

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(copied, ["alpha\nbeta"], "the card copies its ANSI-free plain text");
    assert.equal(card.isExpanded(), true, "copying does not toggle the card");
    assert.equal(card.pinState(), "auto", "copying writes no manual pin");
  });

  it("opens the full view from the rightmost 13 columns of the title row", () => {
    const { card, context } = makeCard();
    context.density = "compact";
    const document: FullViewDocument = { title: "命令输出", lines: () => ["a"], plainText: () => "a" };
    card.document = document;
    card.render(40);

    let opened: FullViewDocument | undefined;
    context.openFullView = (source) => {
      opened = source;
    };

    card.handleMouse(click({ x: 30, y: 0 }));

    assert.equal(opened, document);
    assert.equal(card.isExpanded(), false, "opening the reader does not toggle the card");
  });

  it("ignores non-left and non-click mouse events", () => {
    const { card } = makeCard();
    assert.equal(card.handleMouse(click({ type: "move" })), undefined);
    assert.equal(card.handleMouse(click({ button: "right" })), undefined);
  });
});

describe("BaseCard width safety", () => {
  it("pads to the exact width and never overflows from 1 to 64 columns", () => {
    for (const style of ["framed", "rail"] as const) {
      const card = new ProbeCard("w", createCardContext({ cardStyle: style }), [
        "中文测试".repeat(8),
        "a very long ascii line that must be cut",
      ]);
      card.footer = "尾部提示";

      for (let width = 1; width <= 64; width++) {
        const lines = card.render(width);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${style} ${width} cols: ${visibleWidth(line)}`);
        }
      }
    }
  });

  it("handles width 0 and negative widths by clamping to one column", () => {
    const { card } = makeCard(["x"]);
    for (const width of [0, -5]) {
      for (const line of card.render(width)) assert.ok(visibleWidth(line) <= 1);
    }
  });
});

describe("BaseCard text sources", () => {
  it("exposes the raw searchable text and an async reader for spilled content", async () => {
    const { card } = makeCard();
    assert.equal(card.plainText(), "out");
    assert.equal(await card.readPlainText(), "out");
  });

  it("returns the full-view document for the reader", () => {
    const { card } = makeCard();
    assert.equal(card.fullViewDocument(), undefined);

    card.document = { title: "x", lines: () => ["x"], plainText: () => "x" };
    assert.equal(card.fullViewDocument()?.title, "x");
  });
});