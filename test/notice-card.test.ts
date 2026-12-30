import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { NoticeCard } from "../src/ui/cards/notice-line.js";

describe("NoticeCard", () => {
  it("wraps text to the width, styles it, and pads every line", () => {
    const card = new NoticeCard("⚠ 服务端正在重试：Reconnecting... 2/5", { style: (text) => `\x1b[33m${text}\x1b[39m` });
    const lines = card.render(24);

    assert.ok(lines.length > 1, "long notices wrap instead of clipping");
    for (const line of lines) {
      assert.equal(visibleWidth(line), 24);
      assert.match(line, /^\x1b\[33m/, "the provided style is applied");
    }
    assert.match(lines.join("").replace(/\s+/g, ""), /Reconnecting/);
  });

  it("strips nothing but keeps text with wide characters inside the width", () => {
    const card = new NoticeCard("中文提示信息".repeat(4));
    for (const width of [40, 20, 10]) {
      for (const line of card.render(width)) {
        assert.ok(visibleWidth(line) <= width);
      }
    }
    assert.match(stripTerminalSequences(card.render(40)[0] ?? ""), /中文提示信息/);
  });

  it("returns the same array for an unchanged width", () => {
    const card = new NoticeCard("cached notice");
    assert.equal(card.render(30), card.render(30));
  });
});
describe("NoticeCard action line", () => {
  it("renders a clickable action on its own row and fires it once", () => {
    let clicks = 0;
    const card = new NoticeCard("该旧格式会话无法直接分页，建议分叉为新会话继续", {
      action: { label: "[分叉为新会话]", onClick: () => (clicks += 1) },
    });
    const lines = card.render(60).map((line) => stripTerminalSequences(line));

    const row = lines.findIndex((line) => line.includes("[分叉为新会话]"));
    assert.ok(row >= 0, lines.join("\n"));
    const column = visibleWidth((lines[row] ?? "").slice(0, (lines[row] ?? "").indexOf("[分叉为新会话]")));
    const event = { type: "click", button: "left", x: column + 1, y: row, width: 60 } as TuiMouseEvent;

    assert.deepEqual(card.handleMouse(event), { handled: true });
    assert.equal(clicks, 1);
    assert.equal(card.handleMouse({ ...event, y: 0 } as TuiMouseEvent), undefined, "the text row is inert");
    assert.equal(clicks, 1);
  });
});
