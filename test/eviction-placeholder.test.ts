import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { createTheme, BUILTIN_PALETTES } from "../src/render/palette.js";
import {
  EvictionPlaceholder,
  evictionPlaceholderText,
} from "../src/ui/eviction-placeholder.js";

/**
 * The single 1-line collapse placeholder (`performance-and-windowing.md` §2.3):
 *
 * > 文案：`⋯ 上方 N 个较早的 Turn 已收起（释放内存） · 点击此处重新展开`（dim/muted 样式，可点击）
 *
 * It is always the first component of the timeline document, so a later upward page insert
 * lands *below* it. Exactly one exists at any time.
 */

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

const click = (x: number, y: number, button: "left" | "right" = "left"): TuiMouseEvent =>
  ({
    type: "click",
    button,
    x,
    y,
    width: 80,
    modifiers: { shift: false, alt: false, ctrl: false, meta: false },
  }) as unknown as TuiMouseEvent;

describe("evictionPlaceholderText", () => {
  it("uses the exact wording from the spec", () => {
    assert.equal(
      evictionPlaceholderText(37),
      "⋯ 上方 37 个较早的 Turn 已收起（释放内存） · 点击此处重新展开",
    );
    assert.equal(evictionPlaceholderText(1), "⋯ 上方 1 个较早的 Turn 已收起（释放内存） · 点击此处重新展开");
  });
});

describe("EvictionPlaceholder", () => {
  const make = (count: number, onActivate = (): void => {}): EvictionPlaceholder =>
    new EvictionPlaceholder({ count, theme, onActivate });

  it("renders exactly one dim line, padded to the width", () => {
    const placeholder = make(12);
    const lines = placeholder.render(80);

    assert.equal(lines.length, 1, "the placeholder is always exactly one visual row");
    assert.equal(visibleWidth(lines[0] ?? ""), 80, "padded to the available width");
    assert.match(stripTerminalSequences(lines[0] ?? ""), /上方 12 个较早的 Turn 已收起/);
    assert.match(lines[0] ?? "", /\x1B\[/, "rendered in a muted style, not bare text");
  });

  it("renders no rows when nothing is collapsed (the placeholder is always document child 0)", () => {
    const placeholder = make(0);
    assert.deepEqual(placeholder.render(80), [], "a zero-count placeholder must not occupy a line");
    assert.equal(placeholder.handleMouse(click(4, 0)), undefined, "and it cannot be clicked");
  });

  it("returns the same array reference while the count is unchanged", () => {
    const placeholder = make(12);
    assert.equal(placeholder.render(80), placeholder.render(80));
  });

  it("rebuilds when the count changes", () => {
    const placeholder = make(12);
    const before = placeholder.render(80);
    placeholder.setCount(7);
    const after = placeholder.render(80);

    assert.notEqual(after, before);
    assert.equal(placeholder.count, 7);
    assert.match(stripTerminalSequences(after[0] ?? ""), /上方 7 个较早的 Turn 已收起/);
  });

  it("activates on a left click anywhere on its single row", () => {
    let activations = 0;
    const placeholder = make(12, () => {
      activations += 1;
    });

    assert.deepEqual(placeholder.handleMouse(click(4, 0)), { handled: true });
    assert.equal(activations, 1, "clicking the placeholder re-expands the adjacent window");
  });

  it("ignores other buttons and rows", () => {
    let activations = 0;
    const placeholder = make(12, () => {
      activations += 1;
    });

    assert.equal(placeholder.handleMouse(click(4, 1)), undefined, "it only owns row 0");
    assert.equal(placeholder.handleMouse(click(4, 0, "right")), undefined);
    assert.equal(activations, 0);
  });
});