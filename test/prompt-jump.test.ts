import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Container, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { OSC133_PROMPT_START, dim } from "../src/render/styles.js";
import { UserMessageCard } from "../src/ui/cards/user-message.js";
import { PROMPT_JUMP_HELP, findPromptJumpTarget, promptRows } from "../src/ui/prompt-jump.js";

/** `^\x1b]133;A(?:\x07|\x1b\\)` — the exact expression pi-tui's prompt jump scans with. */
const PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;

const countMarkers = (lines: readonly string[]): number => lines.filter((line) => PROMPT_START.test(line)).length;

/** A one-line non-card row (turn separator), as the timeline mounts it. */
function separator(): Container {
  const container = new Container();
  container.addChild({
    invalidate: () => {},
    render: (width: number) => [truncateToWidth(dim("— Turn 已中断 —"), width, "", true)],
  });
  return container;
}

describe("OSC 133 prompt markers on rendered user messages", () => {
  it("puts the marker at byte 0 of line 0 and nowhere else", () => {
    const card = new UserMessageCard("帮我看看 src/ui/app.ts 里的报错\n第二行不该带标记\n\n第四行");
    const lines = card.render(40);

    assert.equal(lines[0]?.startsWith(OSC133_PROMPT_START), true);
    assert.match(lines[0] ?? "", PROMPT_START);
    assert.equal(countMarkers(lines), 1, "exactly one marker per message");
    // No SGR, space, or border character may precede the marker.
    assert.equal(lines[0]?.slice(0, OSC133_PROMPT_START.length), OSC133_PROMPT_START);
    assert.equal(lines[0]?.charCodeAt(0), 0x1b);
  });

  it("keeps the marker on steered messages too", () => {
    const card = new UserMessageCard("插一句：先跑测试", { steer: true });
    const lines = card.render(32);
    assert.equal(lines[0]?.startsWith(OSC133_PROMPT_START), true);
    assert.equal(countMarkers(lines), 1);
    assert.match(lines[0] ?? "", /插话/);
  });

  it("is zero-width: visibleWidth is identical with and without the marker", () => {
    for (const width of [8, 24, 80]) {
      const lines = new UserMessageCard("你好，世界 hello").render(width);
      const first = lines[0] ?? "";
      const withoutMarker = first.replace(OSC133_PROMPT_START, "");
      assert.equal(visibleWidth(first), visibleWidth(withoutMarker));
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `line fits ${String(width)}`);
    }
  });

  it("marks every user message once when mounted in a timeline, including after a spacer", () => {
    const timeline = new Container();
    timeline.addChild(new UserMessageCard("第一条"));
    timeline.addChild(separator());
    timeline.addChild(new UserMessageCard("第二条", { steer: true }));
    timeline.addChild(separator());
    timeline.addChild(new UserMessageCard("第三条"));

    const lines = timeline.render(48);
    assert.equal(countMarkers(lines), 3);
    for (const row of promptRows(lines)) {
      assert.equal(lines[row]?.startsWith(OSC133_PROMPT_START), true);
    }
    assert.equal(promptRows(lines).length, 3);
  });
});

describe("prompt jump help copy", () => {
  it("names the Shift chords first and explains the Mission Control caveat", () => {
    assert.match(PROMPT_JUMP_HELP, /^Ctrl\+Shift\+↑ \/ Ctrl\+Shift\+↓/);
    assert.match(PROMPT_JUMP_HELP, /Mission Control/);
  });
});

describe("prompt jump", () => {
  const lines = [
    `${OSC133_PROMPT_START} first prompt`,
    "body",
    "body",
    `${OSC133_PROMPT_START} second prompt`,
    "body",
    "body",
    `${OSC133_PROMPT_START} third prompt`,
    "body",
  ];

  it("finds the nearest prompt strictly above/below the current row", () => {
    assert.equal(findPromptJumpTarget(lines, 4, -1), 3);
    assert.equal(findPromptJumpTarget(lines, 4, 1), 6);
    assert.equal(findPromptJumpTarget(lines, 7, -1), 6);
    assert.equal(findPromptJumpTarget(lines, 0, 1), 3);
  });

  it("never re-selects the current top row and reports the ends", () => {
    assert.equal(findPromptJumpTarget(lines, 0, -1), undefined, "no prompt above the first");
    assert.equal(findPromptJumpTarget(lines, 6, 1), undefined, "no prompt below the last");
    assert.equal(findPromptJumpTarget(lines, 3, -1), 0);
  });

  it("ignores markers that are not the first bytes of a line", () => {
    const decorated = [` \x1b]133;A\x07 spaced`, `\x1b[38;2;1;2;3m\x1b]133;A\x07 styled`];
    assert.deepEqual(promptRows(decorated), []);
  });
});