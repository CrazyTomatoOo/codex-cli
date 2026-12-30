import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { TurnErrorCard } from "../src/ui/cards/turn-error.js";

/**
 * `performance-and-windowing.md` §1.1 and `timeline-layout.md` §7: every rendered row must
 * satisfy `visibleWidth(row) <= width`. `TurnErrorCard` builds framed rows by hand, so unlike
 * `BaseCard` (which guards `width < 4`) it owns its own narrow-width rule.
 */
function card(): TurnErrorCard {
  return new TurnErrorCard({
    message: "app-server 在握手阶段退出（code 1）",
    details: ['error: "thread/start failed"'],
    requestRender: () => {},
    onRetry: () => {},
  });
}

describe("TurnErrorCard narrow widths", () => {
  it("never emits a row wider than the requested width at widths 1-8", () => {
    for (let width = 1; width <= 8; width++) {
      const lines = card().render(width);
      assert.ok(lines.length > 0, `width ${String(width)}: the card still renders something`);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `width ${String(width)}: row ${JSON.stringify(stripTerminalSequences(line))} is ${String(visibleWidth(line))} wide`,
        );
      }
    }
  });

  it("keeps the full framed layout once the width leaves the degenerate range", () => {
    const lines = card().render(40);
    assert.match(stripTerminalSequences(lines[0] ?? ""), /^╭─ ✗ Turn 失败/);
    assert.match(stripTerminalSequences(lines.at(-1) ?? ""), /^╰─+╯$/);
  });
});