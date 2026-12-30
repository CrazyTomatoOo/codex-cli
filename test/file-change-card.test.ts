import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import type { FileChangeInput } from "../src/render/diff-engine.js";
import type { WordDiffFn } from "../src/render/word-diff.js";
import { createCardContext, type CardContext } from "../src/ui/cards/base-card.js";
import { FileChangeCard, renderDiffPreview } from "../src/ui/cards/file-change.js";

const plain = (lines: readonly string[]): string[] => lines.map((line) => stripTerminalSequences(line));

function makeCard(options: {
  density?: "compact" | "standard" | "verbose";
  changes?: readonly FileChangeInput[];
  id?: string;
  highlight?: (code: string, language?: string) => readonly string[];
  wordDiffer?: WordDiffFn;
} = {}): { card: FileChangeCard; context: CardContext } {
  const context = createCardContext({ density: options.density ?? "standard" });
  const card = new FileChangeCard({
    id: options.id ?? "fc-1",
    context,
    changes: options.changes ?? fourChanges(),
    ...(options.highlight === undefined ? {} : { highlight: options.highlight }),
    ...(options.wordDiffer === undefined ? {} : { wordDiffer: options.wordDiffer }),
  });
  return { card, context };
}

function fourChanges(): readonly FileChangeInput[] {
  return [
    { path: "src/a.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-old\n+new" },
    { path: "src/new.ts", kind: "add", movePath: null, diff: "hello\nworld\n" },
    { path: "src/gone.ts", kind: "delete", movePath: null, diff: "bye\n" },
    { path: "src/old.ts", kind: "update", movePath: "src/moved.ts", diff: "@@ -1 +1 @@\n-a\n+b" },
  ];
}

describe("FileChangeCard header and sections", () => {
  it("merges every change into one card with accurate totals and per-file headers", () => {
    const { card } = makeCard();
    const screen = plain(card.render(100)).join("\n");

    assert.match(screen, /修改 4 个文件 · \+4 −3/);
    assert.match(screen, /M src\/a\.ts \+1 −1/);
    assert.match(screen, /A src\/new\.ts \+2 .*新增文件/);
    assert.match(screen, /D src\/gone\.ts −1 .*删除文件/);
    assert.match(screen, /R src\/old\.ts -> src\/moved\.ts \+1 −1/);
  });
});

describe("FileChangeCard per-section pins", () => {
  it("collapses one section independently and leaves the others expanded", () => {
    const { card } = makeCard();
    card.toggleSection("src/new.ts");

    assert.equal(card.sectionPinState("src/new.ts"), "pinned-closed");
    assert.equal(card.sectionPinState("src/gone.ts"), "auto");

    const screen = plain(card.render(100)).join("\n");
    assert.equal(screen.includes("hello"), false, "collapsed section hides its rows");
    assert.match(screen, /A src\/new\.ts \+2 .*新增文件 ▸/);
    assert.match(screen, /bye/, "the sibling section still shows its rows");

    card.toggleSection("src/new.ts");
    assert.equal(card.sectionPinState("src/new.ts"), "pinned-open");
    assert.match(plain(card.render(100)).join("\n"), /hello/);
  });

  it("keeps section pins independent from the card-level pin", () => {
    const { card } = makeCard();
    card.toggleSection("src/a.ts");
    assert.equal(card.sectionPinState("src/a.ts"), "pinned-closed");

    card.togglePin();
    assert.equal(card.isExpanded(), false, "the whole card is collapsed");
    assert.equal(plain(card.render(100)).join("\n").includes("-old"), false);

    card.togglePin();
    assert.equal(card.isExpanded(), true);
    assert.equal(card.sectionPinState("src/a.ts"), "pinned-closed", "the section keeps its own pin");
    assert.equal(plain(card.render(100)).join("\n").includes("-old"), false);
  });
});

describe("FileChangeCard single-file density budgets", () => {
  const updateWithRows = (count: number): FileChangeInput => ({
    path: "src/big.ts",
    kind: "update",
    movePath: null,
    diff: [`@@ -0,0 +1,${String(count)} @@`, ...Array.from({ length: count }, (_, i) => `+line ${String(i)}`)].join("\n"),
  });

  function cardAt(density: "compact" | "standard" | "verbose", count: number): { card: FileChangeCard; context: CardContext } {
    return makeCard({ density, changes: [updateWithRows(count)] });
  }

  const contentLines = (card: FileChangeCard): number =>
    (plain(card.render(100)).join("\n").match(/line \d+/g) ?? []).length;

  it("displays all 10 rows in compact and folds at 11", () => {
    const ten = cardAt("compact", 10);
    assert.equal(contentLines(ten.card), 10);
    assert.doesNotMatch(plain(ten.card.render(100)).join("\n"), /共 10 行/);

    const eleven = cardAt("compact", 11);
    assert.equal(contentLines(eleven.card), 0);
    assert.match(plain(eleven.card.render(100)).join("\n"), /共 11 行 diff \[展开\]/);
    assert.equal(plain(eleven.card.render(100)).join("\n").includes("@@"), false, "compact shows no hunk rows");
  });

  it("displays all 80 rows in standard and folds to at most 5 hunk lines at 81", () => {
    const eighty = cardAt("standard", 80);
    assert.equal(contentLines(eighty.card), 80);

    const eightyOne = cardAt("standard", 81);
    assert.equal(contentLines(eightyOne.card), 0);
    const screen = plain(eightyOne.card.render(100)).join("\n");
    assert.match(screen, /@@ -0,0 \+1,81 @@/);
    assert.match(screen, /共 81 行 diff \[展开\]/);
  });

  it("caps the standard hunk index at 5 location lines", () => {
    const hunks = Array.from({ length: 9 }, (_, hunk) => {
      const body = Array.from({ length: 10 }, (_, line) => `+line ${String(hunk * 10 + line)}`);
      return [`@@ -${String(hunk * 10 + 1)},10 +${String(hunk * 10 + 1)},10 @@`, ...body].join("\n");
    });
    const { card } = makeCard({
      density: "standard",
      changes: [{ path: "many.ts", kind: "update", movePath: null, diff: hunks.join("\n") }],
    });

    const screen = plain(card.render(100)).join("\n");
    assert.equal((screen.match(/@@ -/g) ?? []).length, 5, "at most five hunk location lines");
    assert.match(screen, /共 90 行 diff \[展开\]/);
    assert.equal(/line 0\b/.test(screen), false, "folded standard shows no content rows");
  });

  it("displays all 400 rows in verbose and folds to first/last 8 at 401", () => {
    const fourHundred = cardAt("verbose", 400);
    assert.equal(contentLines(fourHundred.card), 400);

    const fourOhOne = cardAt("verbose", 401);
    assert.equal(contentLines(fourOhOne.card), 16);
    const screen = plain(fourOhOne.card.render(100)).join("\n");
    assert.match(screen, /line 0\b/);
    assert.match(screen, /line 7\b/);
    assert.equal(/line 8\b/.test(screen), false, "the middle is omitted");
    assert.match(screen, /line 393\b/);
    assert.match(screen, /line 400\b/);
    assert.match(screen, /省略中间 385 行（共 401 行 diff）/);
  });
});

describe("FileChangeCard width safety", () => {
  it("keeps every line inside 64/80/128 columns with CJK and very long code", () => {
    const longLine = "+" + "非常长的中文内容".repeat(40);
    const cjk = "  中文上下文 const value = 1;";
    const changes: FileChangeInput[] = [
      {
        path: "src/wide.ts",
        kind: "update",
        movePath: null,
        diff: [`@@ -1,2 +1,2 @@`, cjk, "-旧的删除行", longLine].join("\n"),
      },
      { path: "src/新增.ts", kind: "add", movePath: null, diff: "中文一行\nsecond line\n" },
      { path: "src/删除.ts", kind: "delete", movePath: null, diff: "中文删除\n" },
    ];

    for (const width of [64, 80, 128]) {
      const { card } = makeCard({ changes, density: "verbose" });
      for (const line of card.render(width)) {
        assert.ok(visibleWidth(line) <= width, `${String(width)} columns: ${String(visibleWidth(line))}`);
      }
    }
  });
});

describe("FileChangeCard render caching", () => {
  function counting(): { highlight: (code: string) => readonly string[]; count: () => number } {
    let calls = 0;
    return {
      highlight: (code: string) => {
        calls += 1;
        return [code];
      },
      count: () => calls,
    };
  }

  it("returns the same array reference and never re-highlights on a repeated render", () => {
    const counter = counting();
    const { card } = makeCard({ highlight: counter.highlight });

    const first = card.render(80);
    const callsAfterFirst = counter.count();
    assert.equal(callsAfterFirst, 7, "one highlight per content row");

    const second = card.render(80);
    assert.equal(second, first, "cache hit returns the same array reference");
    assert.equal(counter.count(), callsAfterFirst, "no re-highlight on a cache hit");
  });

  it("re-wraps for a new width without re-highlighting", () => {
    const counter = counting();
    const { card } = makeCard({ highlight: counter.highlight });

    const narrow = card.render(80);
    const calls = counter.count();
    const wide = card.render(128);

    assert.notEqual(wide, narrow);
    assert.equal(counter.count(), calls, "width only changes wrapping");
  });

  it("re-highlights only when content or the theme version changes", () => {
    const counter = counting();
    const { card, context } = makeCard({ highlight: counter.highlight });
    card.render(80);
    const calls = counter.count();

    context.themeVersion += 1;
    card.render(80);
    assert.equal(counter.count(), calls + 7, "theme switch restyles every row");

    card.setChanges([
      { path: "src/one.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-a\n+b" },
    ]);
    card.render(80);
    assert.equal(counter.count(), calls + 7 + 2, "new content is highlighted once");
  });

  it("is unaffected by rendering another card", () => {
    const counter = counting();
    const first = makeCard({ highlight: counter.highlight });
    const other = makeCard({ id: "fc-2", highlight: counter.highlight });
    first.card.render(80);
    const calls = counter.count();

    other.card.render(100);
    first.card.render(80);
    assert.equal(counter.count(), calls + 7, "only the other card highlighted its own rows");
  });
});

describe("FileChangeCard full text, search and copy", () => {
  it("emits an ANSI-free standard patch containing every path and the full content", () => {
    const { card } = makeCard();
    const text = card.plainText();

    assert.equal(text.includes("\x1b"), false, "copy text carries no ANSI");
    assert.match(text, /^diff --git a\/src\/new\.ts b\/src\/new\.ts$/m);
    assert.match(text, /^\+hello$/m);
    assert.match(text, /^diff --git a\/src\/gone\.ts b\/src\/gone\.ts$/m);
    assert.match(text, /^-bye$/m);
    assert.match(text, /^diff --git a\/src\/a\.ts b\/src\/a\.ts$/m);
    assert.equal(card.getSearchableText(), text, "search reads the same plain source");
  });

  it("exposes the complete 401-row diff to the full-view reader even when folded", () => {
    const changes: FileChangeInput[] = [
      {
        path: "src/big.ts",
        kind: "update",
        movePath: null,
        diff: ["@@ -0,0 +1,401 @@", ...Array.from({ length: 401 }, (_, i) => `+line ${String(i)}`)].join("\n"),
      },
    ];
    const { card } = makeCard({ density: "verbose", changes });
    const inline = plain(card.render(100)).join("\n");
    assert.match(inline, /省略中间/);

    const document = card.fullViewDocument();
    assert.ok(document);
    assert.match(document.title, /文件修改/);
    const full = document.lines().map(stripTerminalSequences).join("\n");
    assert.equal((full.match(/line \d+/g) ?? []).length, 401);
    assert.equal(full.includes("省略中间"), false);
    assert.equal(document.plainText(), card.plainText());
  });

  it("renders a width-safe preview for the approvals ticket (#20)", () => {
    const theme = createCardContext({}).theme;
    const lines = renderDiffPreview(fourChanges(), { width: 60, theme });

    assert.ok(lines.length > 0);
    for (const line of lines) assert.equal(visibleWidth(line), 60);
    assert.match(stripTerminalSequences(lines[0] ?? ""), /修改 4 个文件 · \+4 −3/);
    assert.match(lines.map((line) => stripTerminalSequences(line)).join("\n"), /M src\/a\.ts \+1 −1/);
  });
});

describe("FileChangeCard intra-line emphasis", () => {
  const pair: readonly FileChangeInput[] = [
    { path: "src/a.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-const b = 2;\n+const b = 3;" },
  ];

  it("underlines only the changed words, leaving syntax colours composable", () => {
    const { card } = makeCard({ changes: pair, highlight: (code) => [code] });
    const line = plain(card.render(100))[0];
    assert.ok(line !== undefined);

    const rendered = card.render(100).find((entry) => stripTerminalSequences(entry).includes("const b = 2;"));
    assert.ok(rendered);
    assert.match(rendered, /\x1b\[4m2\x1b\[24m/);
    assert.equal(stripTerminalSequences(rendered).includes("    1      - const b = 2;"), true);
  });

  it("falls back to line-only highlighting when the word diff times out", () => {
    const { card } = makeCard({ changes: pair, highlight: (code) => [code], wordDiffer: () => undefined });
    const rendered = card.render(100).join("\n");
    assert.equal(rendered.includes("\x1b[4m"), false);
    assert.match(plain(card.render(100)).join("\n"), /const b = 2;/);
  });

  it("uses the real jsdiff path with syntax highlighting by default", () => {
    const { card } = makeCard({ changes: pair });
    const rendered = card.render(100).find((entry) => stripTerminalSequences(entry).includes("const b = 2;"));
    assert.ok(rendered);
    assert.match(rendered, /\x1b\[4m/);
    assert.equal(stripTerminalSequences(rendered).includes("    1      - const b = 2;"), true);
  });
});

describe("FileChangeCard turn-level diff updates", () => {
  it("refreshes a matching file in place and ignores files this card does not own", () => {
    const { card } = makeCard({
      changes: [
        { path: "src/a.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-old\n+new" },
        { path: "src/b.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-before\n+after" },
      ],
    });

    const aggregate = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+newer",
      "diff --git a/src/c.ts b/src/c.ts",
      "--- /dev/null",
      "+++ b/src/c.ts",
      "@@ -0,0 +1 @@",
      "+brand new",
    ].join("\n");

    assert.equal(card.applyTurnDiff(aggregate), true);
    assert.equal(card.sections.length, 2, "no duplicate section for the unknown file");
    const screen = plain(card.render(100)).join("\n");
    assert.match(screen, /newer/);
    assert.equal(screen.includes("brand new"), false);
    assert.equal((screen.match(/M src\/a\.ts/g) ?? []).length, 1);

    assert.equal(
      card.applyTurnDiff("diff --git a/src/z.ts b/src/z.ts\n--- a/src/z.ts\n+++ b/src/z.ts\n@@ -1 +1 @@\n-a\n+b"),
      false,
    );
  });
});

function click(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 100,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("FileChangeCard empty files and language inference", () => {
  it("shows an empty added file as a label plus +0 with no phantom body rows", () => {
    const { card } = makeCard({
      changes: [{ path: "empty.txt", kind: "add", movePath: null, diff: "" }],
    });
    const screen = plain(card.render(100)).join("\n");

    assert.match(screen, /修改 1 个文件 · \+0 −0/);
    assert.match(screen, /A empty\.txt \+0 .*新增文件/);
    assert.equal(screen.includes("+\n"), false);
    assert.match(card.plainText(), /^diff --git a\/empty\.txt b\/empty\.txt$/m);
    assert.match(card.plainText(), /^\+\+\+ b\/empty\.txt$/m);
  });

  it("highlights by file extension and falls back to plain text for unknown ones", () => {
    const diff = "@@ -1 +1 @@\n-const answer = 42;\n+const answer = 43;";
    const known = makeCard({ changes: [{ path: "src/a.ts", kind: "update", movePath: null, diff }] });
    const unknown = makeCard({ changes: [{ path: "src/a.weird", kind: "update", movePath: null, diff }] });

    const knownLine = known.card.render(100).find((line) => stripTerminalSequences(line).includes("const answer = 42"));
    const unknownLine = unknown.card.render(100).find((line) => stripTerminalSequences(line).includes("const answer = 42"));
    assert.ok(knownLine && unknownLine);
    assert.match(knownLine, /38;2;187;154;247/, "tokyo keyword colour on a TS row");
    assert.doesNotMatch(unknownLine, /38;2;187;154;247/, "unknown extension stays line-coloured");
    assert.match(unknownLine, /38;2;247;118;142/, "deleted code falls back to the theme's red");
  });

  it("toggles a section when its header row is clicked, without touching siblings", () => {
    const { card } = makeCard();
    const rows = plain(card.render(100));
    const y = rows.findIndex((row) => row.includes("src/new.ts"));
    assert.ok(y > 0);

    const result = card.handleMouse(click({ y }));
    assert.deepEqual(result, { handled: true });
    assert.equal(card.sectionPinState("src/new.ts"), "pinned-closed");
    assert.match(plain(card.render(100)).join("\n"), /A src\/new\.ts \+2 .*▸/);
    assert.match(plain(card.render(100)).join("\n"), /M src\/a\.ts \+1 −1 .*▾/);
  });
});
