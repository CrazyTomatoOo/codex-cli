import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { InputQueue } from "../src/backend/input-queue.js";
import { QueuePreviewBar, excerptOf } from "../src/ui/queue-preview.js";

function makeBar(queue: InputQueue) {
  const calls: string[] = [];
  const bar = new QueuePreviewBar({
    queue,
    requestRender: () => {},
    onCancelFirst: () => {
      calls.push("cancel");
      queue.removeFirst();
    },
    onClear: () => {
      calls.push("clear");
      queue.clear();
    },
    onSend: () => {
      calls.push("send");
    },
  });
  return { bar, calls };
}

const click = (x: number): TuiMouseEvent => ({
  type: "click",
  button: "left",
  x,
  y: 0,
  screenX: x,
  screenY: 0,
  width: 80,
  height: 1,
  shift: false,
  alt: false,
  ctrl: false,
});

describe("QueuePreviewBar", () => {
  it("renders zero rows when the queue is empty", () => {
    const queue = new InputQueue();
    const { bar } = makeBar(queue);
    assert.deepEqual(bar.render(80), []);
  });

  it("renders one line with the count and a one-line excerpt", () => {
    const queue = new InputQueue();
    queue.enqueue({ text: "first line\nsecond line" });
    const { bar } = makeBar(queue);

    const lines = bar.render(80);
    assert.equal(lines.length, 1);
    const text = stripTerminalSequences(lines[0]!);
    assert.match(text, /1 条待发/);
    assert.match(text, /first line second line/);
    assert.ok(visibleWidth(lines[0]!) <= 80);
  });

  it("shows the paused state with send and clear controls", () => {
    const queue = new InputQueue();
    queue.enqueue({ text: "pending" });
    queue.pause("interrupted");
    const { bar } = makeBar(queue);

    const text = stripTerminalSequences(bar.render(80)[0]!);
    assert.match(text, /队列已暂停（上次 Turn 被中断）/);
    assert.match(text, /1 条待发：pending/);
    assert.match(text, /\[发送\]/);
    assert.match(text, /\[清空\]/);
  });

  it("routes clicks to the cancel-first and clear controls", () => {
    const queue = new InputQueue();
    queue.enqueue({ text: "first" });
    queue.enqueue({ text: "second" });
    const { bar, calls } = makeBar(queue);

    const line = stripTerminalSequences(bar.render(80)[0]!);
    const cancelX = visibleWidth(line.slice(0, line.indexOf("[取消首条]")));
    bar.handleMouse(click(cancelX));
    assert.deepEqual(calls, ["cancel"]);
    assert.equal(queue.size, 1);

    const clearLine = stripTerminalSequences(bar.render(80)[0]!);
    const clearX = visibleWidth(clearLine.slice(0, clearLine.indexOf("[清空]")));
    bar.handleMouse(click(clearX));
    assert.deepEqual(calls, ["cancel", "clear"]);
    assert.equal(queue.size, 0);
  });

  it("clips the excerpt to 30 columns and collapses whitespace", () => {
    assert.equal(excerptOf("a\n b\tc"), "a b c");
    assert.ok(visibleWidth(excerptOf("x".repeat(100))) <= 30);
    assert.equal(excerptOf(""), "（空）");
  });
});