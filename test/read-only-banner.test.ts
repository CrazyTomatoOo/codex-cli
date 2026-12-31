import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { ReadOnlyBanner } from "../src/ui/read-only-banner.js";

/**
 * `lifecycle-and-resume.md` §4.4: the read-only banner offers a one-click
 * 「分叉为新会话继续」 action, so a viewer is never stuck retyping `/fork`.
 */
const plain = (banner: ReadOnlyBanner, width = 100): string[] =>
  banner.render(width).map((line) => stripTerminalSequences(line));

function click(x: number, y = 0): TuiMouseEvent {
  return { type: "click", button: "left", x, y, width: 100, height: 1 } as TuiMouseEvent;
}

describe("ReadOnlyBanner", () => {
  it("renders zero rows when disabled and the hint plus fork action when enabled", () => {
    const banner = new ReadOnlyBanner({ onFork: () => {} });
    assert.deepEqual(banner.render(100), []);

    banner.setEnabled(true);
    const line = plain(banner)[0] ?? "";
    assert.match(line, /只读模式 · 仅供浏览历史/);
    assert.match(line, /\[分叉为新会话继续\]/);
    assert.ok(visibleWidth(line) <= 100);
  });

  it("forks when the action is clicked, and only then", () => {
    let forks = 0;
    const banner = new ReadOnlyBanner({ onFork: () => (forks += 1) });
    banner.setEnabled(true);
    const line = plain(banner)[0] ?? "";
    const index = line.indexOf("[分叉为新会话继续]");
    assert.ok(index >= 0);
    const column = visibleWidth(line.slice(0, index));

    assert.equal(banner.handleMouse(click(2))?.handled, undefined, "the text before the action is inert");
    assert.equal(forks, 0);

    const result = banner.handleMouse(click(column + 1));
    assert.deepEqual(result, { handled: true });
    assert.equal(forks, 1);

    // Outside the action's columns nothing happens either.
    banner.handleMouse(click(column + visibleWidth("[分叉为新会话继续]") + 1));
    assert.equal(forks, 1);
  });
});
