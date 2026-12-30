import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { DiffRow } from "../src/render/diff-engine.js";
import { attachInlineSegments, MAX_WORD_DIFF_CHARS, wordDiff, type WordDiffFn } from "../src/render/word-diff.js";

const changedText = (segs: readonly { text: string; changed: boolean }[] | undefined): string =>
  (segs ?? []).filter((seg) => seg.changed).map((seg) => seg.text).join("");

const row = (kind: DiffRow["kind"], text: string, oldLine: number | null = null, newLine: number | null = null): DiffRow => ({
  kind,
  oldLine,
  newLine,
  text,
  noNewline: false,
});

describe("wordDiff", () => {
  it("marks only the changed word on each side of a similar pair", () => {
    const result = wordDiff("const b = 2;", "const b = 3;");
    assert.ok(result);
    assert.equal(changedText(result.removed), "2");
    assert.equal(changedText(result.added), "3");
    assert.equal(result.removed.map((seg) => seg.text).join(""), "const b = 2;");
    assert.equal(result.added.map((seg) => seg.text).join(""), "const b = 3;");
  });

  it("refuses to pair a complete rewrite so unrelated lines stay line-coloured", () => {
    assert.equal(wordDiff("function alpha() {}", "totally different content here"), undefined);
  });

  it("skips absurdly long lines without asking jsdiff", () => {
    const long = "x".repeat(MAX_WORD_DIFF_CHARS + 1);
    assert.equal(wordDiff(long, long), undefined);
  });
});

describe("attachInlineSegments", () => {
  it("pairs contiguous delete/add blocks 1:1 and leaves unpaired deletes plain", () => {
    const rows = [row("del", "keep 1", 1), row("del", "drop 2", 2), row("add", "keep 3", null, 1)];
    const attached = attachInlineSegments(rows);

    assert.equal(changedText(attached[0]?.segs), "1");
    assert.equal(attached[1]?.segs, undefined, "the unpaired delete keeps line-level highlighting");
    assert.equal(changedText(attached[2]?.segs), "3");
  });

  it("keeps the original rows untouched", () => {
    const rows = [row("del", "a = 1", 1), row("add", "a = 2", null, 1)];
    const attached = attachInlineSegments(rows);

    assert.equal(rows[0]?.segs, undefined);
    assert.notEqual(attached, rows);
  });

  it("falls back to line-level highlighting when the differ times out or throws", () => {
    const timeout: WordDiffFn = () => undefined;
    const throwing: WordDiffFn = () => {
      throw new Error("boom");
    };

    for (const differ of [timeout, throwing]) {
      const attached = attachInlineSegments([row("del", "-a"), row("add", "+b")], differ);
      assert.equal(attached[0]?.segs, undefined);
      assert.equal(attached[1]?.segs, undefined);
    }
  });
});
