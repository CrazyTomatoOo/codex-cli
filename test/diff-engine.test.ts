import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normalizeFileChange, sectionTotals } from "../src/render/diff-engine.js";
import { parseUnifiedDiff } from "../src/render/diff-engine.js";

const patch = (lines: readonly string[]): string => lines.join("\n");

const standardPatch = patch([
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1234567..89abcde 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3,7 +3,7 @@ export function f() {",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  " const c = 4;",
]);

describe("parseUnifiedDiff", () => {
  it("parses one file with hunk line numbers and does not count --- / +++ headers as rows", () => {
    const parsed = parseUnifiedDiff(standardPatch);

    assert.equal(parsed.files.length, 1);
    const file = parsed.files[0];
    assert.ok(file);
    assert.equal(file.oldPath, "src/a.ts");
    assert.equal(file.newPath, "src/a.ts");
    assert.deepEqual(
      file.rows.map((row) => row.kind),
      ["hunk", "ctx", "del", "add", "ctx"],
    );
    assert.deepEqual(
      file.rows.map((row) => [row.oldLine, row.newLine]),
      [
        [null, null],
        [3, 3],
        [4, null],
        [null, 4],
        [5, 5],
      ],
    );
    assert.deepEqual(
      file.rows.map((row) => row.text),
      ["@@ -3,7 +3,7 @@ export function f() {", "const a = 1;", "const b = 2;", "const b = 3;", "const c = 4;"],
    );
    assert.equal(file.added, 1);
    assert.equal(file.deleted, 1);
  });
});
describe("parseUnifiedDiff tolerance", () => {
  it("keeps +++ / --- lines inside a hunk as content, not file headers", () => {
    const parsed = parseUnifiedDiff(
      patch([
        "@@ -1,2 +1,2 @@",
        "--- content line",
        "+++ content line",
      ]),
    );
    const file = parsed.files[0];
    assert.ok(file);
    assert.deepEqual(file.rows.map((row) => row.kind), ["hunk", "del", "add"]);
    assert.deepEqual(file.rows.map((row) => row.text), ["@@ -1,2 +1,2 @@", "-- content line", "++ content line"]);
    assert.equal(file.added, 1);
    assert.equal(file.deleted, 1);
  });

  it("attaches \\ No newline at end of file to the previous row without advancing counters", () => {
    const parsed = parseUnifiedDiff(
      patch([
        "@@ -1,1 +1,1 @@",
        "-old",
        "\\ No newline at end of file",
        "+new",
        "\\ No newline at end of file",
      ]),
    );
    const file = parsed.files[0];
    assert.ok(file);
    assert.equal(file.rows.length, 3);
    assert.equal(file.rows.filter((row) => row.kind === "del")[0]?.noNewline, true);
    assert.equal(file.rows.filter((row) => row.kind === "add")[0]?.noNewline, true);
    assert.equal(file.added, 1);
    assert.equal(file.deleted, 1);
  });
});

describe("parseUnifiedDiff transport tolerance", () => {
  it("normalizes CRLF so no row text or line count carries a carriage return", () => {
    const parsed = parseUnifiedDiff(
      ["@@ -1,2 +1,2 @@", " ctx", "-old", "+new", ""].join("\r\n"),
    );
    const file = parsed.files[0];
    assert.ok(file);
    assert.deepEqual(file.rows.map((row) => row.text), ["@@ -1,2 +1,2 @@", "ctx", "old", "new"]);
    assert.equal(file.rows.some((row) => row.text.includes("\r")), false);
    assert.equal(file.added, 1);
    assert.equal(file.deleted, 1);
  });

  it("parses a headerless patch as one implicit file", () => {
    const parsed = parseUnifiedDiff(["@@ -1 +1 @@", "-a", "+b"].join("\n"));
    assert.equal(parsed.files.length, 1);
    const file = parsed.files[0];
    assert.ok(file);
    assert.equal(file.oldPath, null);
    assert.equal(file.newPath, null);
    assert.deepEqual(file.rows.map((row) => row.kind), ["hunk", "del", "add"]);
  });

  it("splits a multi-file patch and preserves rename / binary metadata", () => {
    const parsed = parseUnifiedDiff(
      patch([
        "diff --git a/src/a.ts b/src/b.ts",
        "similarity index 88%",
        "rename from src/a.ts",
        "rename to src/b.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
        "diff --git a/logo.png b/logo.png",
        "index 1111111..2222222 100644",
        "Binary files a/logo.png and b/logo.png differ",
      ]),
    );
    assert.equal(parsed.files.length, 2);
    assert.equal(parsed.files[0]?.renameFrom, "src/a.ts");
    assert.equal(parsed.files[0]?.renameTo, "src/b.ts");
    assert.equal(parsed.files[0]?.added, 1);
    assert.equal(parsed.files[1]?.binary, true);
    assert.deepEqual(parsed.files[1]?.rows, []);
  });

  it("accepts a partial hunk whose declared count exceeds the delivered rows", () => {
    const parsed = parseUnifiedDiff(["@@ -1,99 +1,99 @@", " only one line"].join("\n"));
    const file = parsed.files[0];
    assert.ok(file);
    assert.equal(file.rows.length, 2);
    assert.equal(file.rows[1]?.oldLine, 1);
    assert.equal(file.rows[1]?.newLine, 1);
    assert.equal(file.added, 0);
    assert.equal(file.deleted, 0);
  });
});

describe("normalizeFileChange whole-file payloads", () => {
  it("turns an add file's raw text into + rows without a phantom hunk row", () => {
    const section = normalizeFileChange({
      path: "src/new.ts",
      kind: "add",
      movePath: null,
      diff: "export const a = 1;\nexport const b = 2;\n",
    });

    assert.equal(section.status, "A");
    assert.equal(section.label, "新增文件");
    assert.equal(section.added, 2);
    assert.equal(section.deleted, 0);
    assert.deepEqual(
      section.rows.map((row) => row.kind),
      ["add", "add"],
    );
    assert.deepEqual(
      section.rows.map((row) => row.text),
      ["export const a = 1;", "export const b = 2;"],
    );
    assert.match(section.patchText, /^diff --git a\/src\/new\.ts b\/src\/new\.ts$/m);
    assert.match(section.patchText, /^\+\+\+ b\/src\/new\.ts$/m);
    assert.match(section.patchText, /^@@ -0,0 \+1,2 @@$/m);
  });
});

describe("normalizeFileChange edge cases", () => {
  it("turns a delete file's raw text into - rows and keeps embedded markers as content", () => {
    const section = normalizeFileChange({
      path: "src/old.ts",
      kind: "delete",
      movePath: null,
      diff: "-keep me\n+keep me too\n",
    });

    assert.equal(section.status, "D");
    assert.equal(section.label, "删除文件");
    assert.equal(section.added, 0);
    assert.equal(section.deleted, 2);
    assert.deepEqual(section.rows.map((row) => row.kind), ["del", "del"]);
    assert.deepEqual(section.rows.map((row) => row.text), ["-keep me", "+keep me too"]);
    assert.match(section.patchText, /^--keep me$/m);
    assert.match(section.patchText, /^\+\+\+ \/dev\/null$/m);
  });

  it("produces zero rows for an empty added or deleted file", () => {
    const added = normalizeFileChange({ path: "empty.txt", kind: "add", movePath: null, diff: "" });
    const deleted = normalizeFileChange({ path: "empty.txt", kind: "delete", movePath: null, diff: "" });

    assert.deepEqual(added.rows, []);
    assert.equal(added.added, 0);
    assert.equal(added.deleted, 0);
    assert.deepEqual(deleted.rows, []);
    assert.equal(deleted.added, 0);
    assert.equal(deleted.deleted, 0);
    assert.match(added.patchText, /^diff --git a\/empty\.txt b\/empty\.txt$/m);
    assert.match(added.patchText, /^\+\+\+ b\/empty\.txt$/m);
    assert.match(deleted.patchText, /^\+\+\+ \/dev\/null$/m);
    assert.deepEqual(
      parseUnifiedDiff(added.patchText).files[0]?.rows.filter((row) => row.kind !== "hunk"),
      [],
      "no phantom added row",
    );
  });

  it("does not invent a phantom line for a trailing newline", () => {
    const withNewline = normalizeFileChange({ path: "a.txt", kind: "add", movePath: null, diff: "one\n" });
    const withoutNewline = normalizeFileChange({ path: "a.txt", kind: "add", movePath: null, diff: "one" });
    const blankLine = normalizeFileChange({ path: "a.txt", kind: "add", movePath: null, diff: "one\n\n" });

    assert.deepEqual(withNewline.rows.map((row) => row.text), ["one"]);
    assert.deepEqual(withoutNewline.rows.map((row) => row.text), ["one"]);
    assert.deepEqual(blankLine.rows.map((row) => row.text), ["one", ""]);
    assert.equal(withNewline.added, 1);
    assert.equal(blankLine.added, 2);
  });

  it("marks an update with move_path as a rename and hides the Moved to trailer", () => {
    const section = normalizeFileChange({
      path: "src/old.ts",
      kind: "update",
      movePath: "src/new.ts",
      diff: "@@ -1 +1 @@\n-a\n+b\n\nMoved to: src/new.ts",
    });

    assert.equal(section.status, "R");
    assert.equal(section.displayPath, "src/old.ts -> src/new.ts");
    assert.equal(section.added, 1);
    assert.equal(section.deleted, 1);
    assert.equal(section.patchText.includes("Moved to:"), false);
    assert.match(section.patchText, /^\+b$/m);
  });

  it("sums accurate +A −D totals across add / delete / update files", () => {
    const sections = [
      normalizeFileChange({ path: "a.ts", kind: "add", movePath: null, diff: "1\n2\n3\n" }),
      normalizeFileChange({ path: "b.ts", kind: "delete", movePath: null, diff: "1\n2\n" }),
      normalizeFileChange({ path: "c.ts", kind: "update", movePath: null, diff: "@@ -1 +1 @@\n-x\n+y\n+z" }),
    ];

    assert.deepEqual(sectionTotals(sections), { added: 5, deleted: 3 });
  });
});

describe("normalizeFileChange update metadata", () => {
  it("keeps the path in the copy patch when an update carries no diff", () => {
    const section = normalizeFileChange({ path: "src/script.ts", kind: "update", movePath: null, diff: "" });

    assert.deepEqual(section.rows, []);
    assert.equal(section.added, 0);
    assert.equal(section.deleted, 0);
    assert.match(section.patchText, /^diff --git a\/src\/script\.ts b\/src\/script\.ts$/m);
    assert.match(section.patchText, /^--- a\/src\/script\.ts$/m);
  });
});
