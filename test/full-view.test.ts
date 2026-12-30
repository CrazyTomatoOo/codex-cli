import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import type { FullViewDocument } from "../src/ui/cards/base-card.js";
import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { FullViewOverlay } from "../src/ui/overlays/full-view.js";

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");

function doc(lines: readonly string[], overrides: Partial<FullViewDocument> = {}): FullViewDocument {
  return {
    title: "命令输出",
    lines: () => lines,
    plainText: () => lines.join("\n"),
    ...overrides,
  };
}

function makeOverlay(
  document: FullViewDocument,
  options: { height?: number; copyText?: (text: string) => void; notify?: (message: string) => void; onClose?: () => void } = {},
): FullViewOverlay {
  return new FullViewOverlay({
    document,
    theme,
    height: options.height ?? 20,
    ...(options.copyText === undefined ? {} : { copyText: options.copyText }),
    ...(options.notify === undefined ? {} : { notify: options.notify }),
    ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
  });
}

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

describe("FullViewOverlay chrome", () => {
  it("captures viewport input and renders a bordered reader of the requested height", () => {
    const overlay = makeOverlay(doc(Array.from({ length: 100 }, (_, i) => `line ${String(i)}`)));
    assert.equal(overlay.capturesViewportInput, true);

    const lines = overlay.render(72);
    assert.equal(lines.length, 20);
    for (const line of lines) assert.equal(visibleWidth(line), 72);

    const text = plain(lines);
    assert.match(text[0] ?? "", /^╭─ 全文 · 命令输出/);
    assert.match(text[0] ?? "", /╮$/);
    assert.match(text.at(-1) ?? "", /^╰─+╯$/);
    assert.match(text.join("\n"), /line 0/);
    assert.match(text.join("\n"), /↑↓ PgUp\/PgDn 滚动/);
    assert.match(text.join("\n"), /q\/Esc 关闭/);
  });

  it("renders its own slice instead of relying on a ScrollView", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i)}`);
    const overlay = makeOverlay(doc(lines), { height: 8 });
    const rendered = plain(overlay.render(60)).join("\n");

    assert.equal(rendered.includes("line 0"), true);
    assert.equal(rendered.includes("line 99"), false);
    assert.ok((rendered.match(/line \d+/g) ?? []).length <= 5, "only the viewport slice is rendered");
  });

  it("stays inside the width from 1 to 64 columns at every height", () => {
    const overlay = makeOverlay(doc(["中文内容".repeat(30)]), { height: 6 });
    for (let width = 1; width <= 64; width++) {
      for (const line of overlay.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${visibleWidth(line)}`);
    }
    for (const height of [1, 2, 3, 4]) {
      const small = makeOverlay(doc(["x", "y"]), { height });
      assert.equal(small.render(20).length, height);
    }
  });
});

describe("FullViewOverlay navigation", () => {
  it("scrolls with arrows and page keys", () => {
    const overlay = makeOverlay(doc(Array.from({ length: 100 }, (_, i) => `line ${String(i)}`)), { height: 8 });
    overlay.render(60);
    assert.equal(overlay.scrollTop, 0);

    overlay.handleInput("\x1b[B");
    assert.equal(overlay.scrollTop, 1);
    assert.match(plain(overlay.render(60)).join("\n"), /line 1/);

    overlay.handleInput("\x1b[6~");
    assert.equal(overlay.scrollTop, 6, "pageDown advances by the content viewport height");

    overlay.handleInput("\x1b[A");
    assert.equal(overlay.scrollTop, 5);

    overlay.handleInput("\x1b[5~");
    assert.equal(overlay.scrollTop, 0, "pageUp clamps at the top");
  });

  it("pans 12 columns on left/right and resets with 0", () => {
    const overlay = makeOverlay(doc(["abcdefghijklmnopqrstuvwxyz0123456789"]), { height: 6 });
    overlay.render(30);
    overlay.handleInput("m");
    assert.equal(overlay.wrap, false);
    overlay.handleInput("\x1b[C");
    assert.equal(overlay.panColumn, 12);

    const rendered = plain(overlay.render(30)).join("\n");
    assert.match(rendered, /mnopqrstuvwxyz/);

    overlay.handleInput("\x1b[D");
    assert.equal(overlay.panColumn, 0);

    overlay.handleInput("\x1b[C");
    overlay.handleInput("0");
    assert.equal(overlay.panColumn, 0);
  });

  it("toggles soft wrap with m and brings the wrapped tail into view", () => {
    const content = `${"A".repeat(50)} TAIL-MARKER`;
    const overlay = makeOverlay(doc([content]), { height: 8 });
    overlay.render(30);

    assert.equal(overlay.wrap, true, "soft wrap is the default for a reader");
    assert.match(plain(overlay.render(30)).join("\n"), /TAIL-MARKER/);

    overlay.handleInput("m");
    assert.equal(overlay.wrap, false);
    assert.doesNotMatch(plain(overlay.render(30)).join("\n"), /TAIL-MARKER/);

    overlay.handleInput("m");
    assert.equal(overlay.wrap, true);
    assert.match(plain(overlay.render(30)).join("\n"), /TAIL-MARKER/);
  });

  it("clips scrolling at the end of the document", () => {
    const overlay = makeOverlay(doc(["one", "two"]), { height: 6 });
    overlay.render(40);
    for (let index = 0; index < 10; index++) overlay.handleInput("\x1b[B");
    assert.equal(overlay.scrollTop, 0, "all content fits; there is nowhere to scroll");
  });
});

describe("FullViewOverlay copy and close", () => {
  it("copies the full plain text (not just the visible slice) and shows a toast", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i)}`);
    let copied = "";
    let toast = "";
    const overlay = makeOverlay(doc(lines), {
      copyText: (text) => {
        copied = text;
      },
      notify: (message) => {
        toast = message;
      },
    });
    overlay.render(60);

    overlay.handleInput("c");
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(copied, lines.join("\n"));
    assert.match(toast, /已复制/);
    assert.match(toast, /KB|B/);
  });

  it("prefers the async full text for a spilled buffer", async () => {
    let copied = "";
    const overlay = makeOverlay(
      doc(["tail only"], { readPlainText: () => Promise.resolve("the full spilled text") }),
      { copyText: (text) => (copied = text) },
    );
    overlay.handleInput("c");
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(copied, "the full spilled text");
  });

  it("closes on q and Esc, exactly once", () => {
    let closes = 0;
    const overlay = makeOverlay(doc(["x"]), {
      onClose: () => {
        closes += 1;
      },
    });

    overlay.handleInput("q");
    overlay.handleInput("\x1b");
    assert.equal(closes, 2);
  });
});

describe("FullViewOverlay live data", () => {
  it("loads the full spilled content asynchronously on open", async () => {
    const tail = ["line 99"];
    const full = Array.from({ length: 100 }, (_, i) => `line ${String(i)}`);
    const overlay = makeOverlay(
      doc(tail, {
        readLines: () => Promise.resolve(full),
      }),
      { height: 8 },
    );
    overlay.render(60);
    assert.doesNotMatch(plain(overlay.render(60)).join("\n"), /line 0\b/);

    await Promise.resolve();
    await Promise.resolve();
    assert.match(plain(overlay.render(60)).join("\n"), /line 0\b/);
  });

  it("follows a running command's appended output while the reader is at the bottom", () => {
    const lines = ["one", "two", "three"];
    const listeners = new Set<() => void>();
    const document: FullViewDocument = {
      title: "运行中",
      lines: () => lines,
      plainText: () => lines.join("\n"),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const overlay = makeOverlay(document, { height: 7 });
    overlay.render(40);
    assert.equal(overlay.scrollTop, 0);

    lines.push("four", "five", "six");
    for (const listener of listeners) listener();
    const rendered = plain(overlay.render(40)).join("\n");
    assert.match(rendered, /six/, "the viewport follows the growing tail");
    assert.equal(overlay.scrollTop, 2);
  });

  it("unsubscribes when the overlay is disposed", () => {
    let subscriptions = 0;
    const document: FullViewDocument = {
      title: "x",
      lines: () => ["x"],
      plainText: () => "x",
      subscribe: () => {
        subscriptions += 1;
        return () => {
          subscriptions -= 1;
        };
      },
    };
    const overlay = makeOverlay(document);
    assert.equal(subscriptions, 1);
    overlay.dispose();
    assert.equal(subscriptions, 0);
  });
});