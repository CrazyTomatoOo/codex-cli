import assert from "node:assert/strict";
import { readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { LogSink, pruneLogs } from "../src/backend/log-file.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-log-"));
  tempDirs.push(dir);
  return dir;
}

/** Creates `count` log files with strictly increasing mtimes (oldest first). */
async function seedLogs(dir: string, count: number, prefix = "app-server"): Promise<string[]> {
  const names: string[] = [];
  const base = Date.now() - count * 1_000;
  for (let index = 0; index < count; index++) {
    const name = `${prefix}-${String(index).padStart(3, "0")}.log`;
    const path = join(dir, name);
    writeFileSync(path, `entry ${index}\n`);
    const seconds = (base + index * 1_000) / 1_000;
    utimesSync(path, seconds, seconds);
    names.push(name);
  }
  return names;
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("log pruning", () => {
  it("keeps the newest 20 files and removes the rest", async () => {
    const dir = await tempDir();
    const names = await seedLogs(dir, 25);

    const removed = await pruneLogs(dir, 20);

    const remaining = readdirSync(dir).sort();
    assert.equal(remaining.length, 20);
    assert.deepEqual(removed.sort(), names.slice(0, 5));
    assert.deepEqual(remaining, names.slice(5));
  });

  it("is a no-op when there are fewer files than the limit", async () => {
    const dir = await tempDir();
    const names = await seedLogs(dir, 3);

    assert.deepEqual(await pruneLogs(dir, 20), []);
    assert.deepEqual(readdirSync(dir).sort(), names);
  });

  it("ignores files that do not match the prefix", async () => {
    const dir = await tempDir();
    await seedLogs(dir, 22);
    writeFileSync(join(dir, "notes.txt"), "keep me");
    writeFileSync(join(dir, "tui-other-1.log"), "keep me too");

    await pruneLogs(dir, 20);

    assert.ok(readdirSync(dir).includes("notes.txt"));
    assert.ok(readdirSync(dir).includes("tui-other-1.log"));
  });
});

describe("LogSink", () => {
  it("appends chunks in order and exposes the log path", async () => {
    const dir = await tempDir();
    const sink = await LogSink.create({ dir, prefix: "app-server", retain: 20 });
    try {
      sink.write("first line\n");
      sink.write("second line\n");
      await sink.flush();

      assert.equal(readFileSync(sink.path, "utf8"), "first line\nsecond line\n");
      assert.match(sink.path, /app-server-.*\.log$/);
    } finally {
      await sink.close();
    }
  });

  it("prunes after creating today's log so the directory never exceeds the limit", async () => {
    const dir = await tempDir();
    await seedLogs(dir, 25);

    const sink = await LogSink.create({ dir, prefix: "app-server", retain: 20 });
    try {
      await sink.flush();
      const names = readdirSync(dir);
      assert.equal(names.length, 20, "the new log counts toward the limit");
      assert.ok(names.includes(sink.path.slice(dir.length + 1)));
    } finally {
      await sink.close();
    }
  });

  it("flushes pending writes on close and ignores writes afterwards", async () => {
    const dir = await tempDir();
    const sink = await LogSink.create({ dir, prefix: "app-server", retain: 20 });

    sink.write("before close\n");
    await sink.close();
    sink.write("after close\n");

    assert.equal(readFileSync(sink.path, "utf8"), "before close\n");
  });
});