import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { AttachmentChipBar, AttachmentStore, type ImageAttachment } from "../src/ui/chips.js";

function attachment(overrides: Partial<ImageAttachment> = {}): ImageAttachment {
  return {
    id: overrides.id ?? "a1",
    path: overrides.path ?? "/tmp/clipboard-a1.png",
    name: overrides.name ?? "screenshot.png",
    widthPx: overrides.widthPx ?? 640,
    heightPx: overrides.heightPx ?? 480,
    bytes: overrides.bytes ?? 12_345,
    mimeType: overrides.mimeType ?? "image/png",
  };
}

function click(x: number, type: TuiMouseEvent["type"] = "click"): TuiMouseEvent {
  return { type, button: "left", x, y: 0, screenX: x, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false };
}

function makeBar(attachments: readonly ImageAttachment[], width = 80) {
  const store = new AttachmentStore();
  for (const item of attachments) store.add(item);
  const removed: ImageAttachment[] = [];
  let cleared = 0;
  const bar = new AttachmentChipBar({
    store,
    requestRender: () => {},
    onRemove: (item) => {
      removed.push(item);
      store.remove(item.id);
    },
    onClear: () => {
      cleared += 1;
      store.clear();
    },
  });
  const lines = bar.render(width);
  return { bar, store, removed, cleared: () => cleared, lines };
}

/** Column of the first occurrence of `needle` in the ANSI-free line. */
function columnOfAnsiFree(line: string, needle: string): number {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
  const index = plain.indexOf(needle);
  assert.ok(index >= 0, `${needle} appears in ${JSON.stringify(plain)}`);
  return index;
}

describe("AttachmentStore", () => {
  it("tracks paths in order and removes by id", () => {
    const store = new AttachmentStore();
    store.add(attachment({ id: "a", path: "/tmp/a.png" }));
    store.add(attachment({ id: "b", path: "/tmp/b.png" }));

    assert.deepEqual(store.paths(), ["/tmp/a.png", "/tmp/b.png"]);
    store.remove("a");
    assert.deepEqual(store.paths(), ["/tmp/b.png"]);
    store.clear();
    assert.equal(store.size, 0);
    assert.deepEqual(store.paths(), []);
  });
});

describe("AttachmentChipBar", () => {
  it("renders zero rows when there are no attachments", () => {
    const { lines } = makeBar([]);
    assert.deepEqual(lines, []);
  });

  it("renders exactly one subtle-background row with the filename and pixel size", () => {
    const { lines } = makeBar([attachment()]);

    assert.equal(lines.length, 1, "exactly one row");
    const line = lines[0];
    assert.match(line, /screenshot\.png/);
    assert.match(line, /640×480/);
    assert.match(line, /\x1b\[48;2;\d+;\d+;\d+m/, "chip carries a dark background");
    assert.doesNotMatch(line, /[╭╮╰╯│─]/, "no heavy frame around the chips");
    assert.equal(visibleWidth(line), 80, "the row is padded to the editor width");
  });

  it("collapses the overflow into +N 个附件 on the same single row", () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      attachment({
        id: `a${String(index)}`,
        path: `/tmp/screenshot-${String(index)}.png`,
        name: `screenshot-${String(index)}.png`,
      }),
    );
    const { bar, lines } = makeBar(many, 44);

    assert.equal(lines.length, 1, "never wraps to a second row");
    assert.ok(visibleWidth(lines[0]) <= 44, `width ${visibleWidth(lines[0])} > 44`);
    assert.match(lines[0], /\+\d+ 个附件/);
    assert.equal(bar.render(44).length, 1, "stable across frames");
  });

  it("removes one attachment when its chip is clicked", () => {
    const { bar, removed, lines } = makeBar([attachment({ id: "a1", name: "first.png" }), attachment({ id: "a2", name: "second.png" })]);
    const chipColumn = columnOfAnsiFree(lines[0], "first.png");

    const result = bar.handleMouse(click(chipColumn));

    assert.deepEqual(result, { handled: true });
    assert.equal(removed.length, 1);
    assert.equal(removed[0]?.id, "a1");
  });

  it("clears every attachment when the clear action is clicked", () => {
    const { bar, cleared, lines } = makeBar([attachment()]);
    const clearColumn = columnOfAnsiFree(lines[0], "清空");

    const result = bar.handleMouse(click(clearColumn));

    assert.deepEqual(result, { handled: true });
    assert.equal(cleared(), 1);
  });

  it("ignores clicks outside the chip regions", () => {
    const { bar, removed, cleared } = makeBar([attachment()]);

    assert.equal(bar.handleMouse(click(70)), undefined);
    assert.equal(removed.length, 0);
    assert.equal(cleared(), 0);
  });
});