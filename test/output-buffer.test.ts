import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { OutputAccumulator, formatByteSize } from "../src/backend/output-buffer.js";

const tempDirs: string[] = [];

async function tempFile(name = "output.log"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-buffer-"));
  tempDirs.push(dir);
  return join(dir, name);
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

const numbered = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${String(index)}`).join("\n") + "\n";

describe("OutputAccumulator in memory", () => {
  it("keeps appended text and exposes line/tail views", () => {
    const buffer = new OutputAccumulator();
    buffer.append("one\ntwo\nthree\n");

    assert.equal(buffer.spilled, false);
    assert.equal(buffer.lineCount, 3);
    assert.deepEqual(buffer.tailLines(2), ["two", "three"]);
    assert.deepEqual(buffer.lines(), ["one", "two", "three"]);
    assert.equal(buffer.rawText(), "one\ntwo\nthree\n");
  });

  it("joins a partial line only when it is completed", () => {
    const buffer = new OutputAccumulator();
    buffer.append("one\ntw");
    assert.deepEqual(buffer.lines(), ["one", "tw"], "the partial line is previewable");

    buffer.append("o\nthree");
    assert.deepEqual(buffer.lines(), ["one", "two", "three"]);
    assert.equal(buffer.lineCount, 3);
  });

  it("normalises CRLF for display but preserves the raw source", () => {
    const buffer = new OutputAccumulator();
    buffer.append("a\r\nb\r\n");

    assert.deepEqual(buffer.lines(), ["a", "b"]);
    assert.equal(buffer.rawText(), "a\r\nb\r\n");
  });

  it("reports zero for empty output", () => {
    const buffer = new OutputAccumulator();
    assert.equal(buffer.lineCount, 0);
    assert.deepEqual(buffer.lines(), []);
    assert.deepEqual(buffer.tailLines(10), []);
  });
});

describe("OutputAccumulator spill", () => {
  it("keeps only the rolling tail in memory and spills the older lines to disk", async () => {
    const path = await tempFile();
    const buffer = new OutputAccumulator({ maxMemoryLines: 3, spillPath: path });
    const full = numbered(10);
    buffer.append(full);

    assert.equal(buffer.spilled, true);
    assert.equal(buffer.lineCount, 10);
    assert.deepEqual(buffer.tailLines(2), ["line 8", "line 9"]);
    assert.equal(buffer.lines().length, 3, "previews can only read the tail budget");
    assert.match(buffer.rawText(), /line 9/, "sync raw text degrades to the tail, never blocks");

    await buffer.flush();
    assert.equal(await readFile(path, "utf8"), Array.from({ length: 7 }, (_, i) => `line ${String(i)}\n`).join(""));

    assert.deepEqual(await buffer.readLines(), full.trimEnd().split("\n"));
    assert.equal(await buffer.readFull(), full);
    await buffer.dispose();
  });

  it("spills incrementally without losing order across append chunks", async () => {
    const path = await tempFile();
    const buffer = new OutputAccumulator({ maxMemoryLines: 2, spillPath: path });
    buffer.append("a\nb\nc\n");
    buffer.append("d\ne");

    assert.deepEqual(buffer.tailLines(5), ["c", "d", "e"], "memory tail plus the in-progress line");
    assert.equal(await buffer.readFull(), "a\nb\nc\nd\ne");
    await buffer.dispose();
  });

  it("resets to authoritative output after an item completes", async () => {
    const path = await tempFile();
    const buffer = new OutputAccumulator({ maxMemoryLines: 2, spillPath: path });
    buffer.append(numbered(10));
    buffer.reset("fresh\ncomplete\n");

    await buffer.flush();
    assert.equal(buffer.spilled, false);
    assert.equal(buffer.lineCount, 2);
    assert.equal(await buffer.readFull(), "fresh\ncomplete\n");
    await buffer.dispose();
  });

  it("removes the temp file on dispose and is idempotent", async () => {
    const path = await tempFile();
    const buffer = new OutputAccumulator({ maxMemoryLines: 1, spillPath: path });
    buffer.append("a\nb\n");
    await buffer.dispose();
    await buffer.dispose();

    await assert.rejects(readFile(path, "utf8"), /ENOENT/);
  });
});

describe("OutputAccumulator notifications", () => {
  it("notifies subscribers on append and stops after unsubscribe", () => {
    const buffer = new OutputAccumulator();
    let calls = 0;
    const unsubscribe = buffer.subscribe(() => {
      calls += 1;
    });

    buffer.append("a");
    buffer.append("b");
    assert.equal(calls, 2);

    unsubscribe();
    buffer.append("c");
    assert.equal(calls, 2);
  });

  it("does not notify for empty deltas", () => {
    const buffer = new OutputAccumulator();
    let calls = 0;
    buffer.subscribe(() => {
      calls += 1;
    });

    buffer.append("");
    assert.equal(calls, 0);
  });
});

describe("formatByteSize", () => {
  it("formats copy/export sizes for the toast", () => {
    assert.equal(formatByteSize(12), "12 B");
    assert.equal(formatByteSize(1200), "1.2 KB");
    assert.equal(formatByteSize(1_572_864), "1.5 MB");
  });
});