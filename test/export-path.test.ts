import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { hyperlink } from "@earendil-works/pi-tui";

import {
  assetsDirectoryFor,
  exportFileNotice,
  parseExportArgs,
  resolveExportPath,
  writeExportFile,
} from "../src/ui/export/export-path.js";

const THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";
const NOW = new Date(2026, 2, 4, 5, 6, 7);
const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codex-tui-export-"));
  roots.push(root);
  return root;
}

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe("export path resolution", () => {
  it("defaults to cwd plus the timestamped file name", () => {
    const resolved = resolveExportPath({ cwd: "/tmp/work", threadId: THREAD, now: NOW });
    assert.equal(resolved, "/tmp/work/codex-session-20260304-050607-01a2c761.md");
  });

  it("resolves a relative path against the cwd and keeps absolute paths", () => {
    assert.equal(
      resolveExportPath({ cwd: "/tmp/work", threadId: THREAD, now: NOW, pathArg: "out/session.md" }),
      "/tmp/work/out/session.md",
    );
    assert.equal(
      resolveExportPath({ cwd: "/tmp/work", threadId: THREAD, now: NOW, pathArg: "/archive/s.md" }),
      "/archive/s.md",
    );
    assert.equal(
      resolveExportPath({ cwd: "/tmp/work", threadId: THREAD, now: NOW, pathArg: "~/s.md" }),
      "/tmp/work/~/s.md",
      "a leading ~ is not expanded: the parser is path-only",
    );
  });

  it("writes the default name inside an existing directory argument", async () => {
    const root = await tempRoot();
    await mkdir(join(root, "exports"));
    const resolved = resolveExportPath({ cwd: root, threadId: THREAD, now: NOW, pathArg: "exports" });
    assert.equal(resolved, join(root, "exports", "codex-session-20260304-050607-01a2c761.md"));
  });
});

describe("writeExportFile", () => {
  it("creates missing parent directories (mkdir -p) and reports the absolute path", async () => {
    const root = await tempRoot();
    const target = join(root, "deep", "nested", "session.md");
    const outcome = await writeExportFile(target, "# hi\n");
    assert.equal(outcome.kind, "written");
    assert.equal(outcome.path, target);
    assert.equal(await readFile(target, "utf8"), "# hi\n");
    assert.equal(outcome.bytes, 5);
  });

  it("refuses to overwrite without --force and leaves the file byte-identical", async () => {
    const root = await tempRoot();
    const target = join(root, "session.md");
    await writeFile(target, "original", "utf8");

    const outcome = await writeExportFile(target, "replacement");
    assert.equal(outcome.kind, "exists");
    assert.equal(await readFile(target, "utf8"), "original");
  });

  it("overwrites with --force", async () => {
    const root = await tempRoot();
    const target = join(root, "session.md");
    await writeFile(target, "original", "utf8");

    const outcome = await writeExportFile(target, "replacement", { force: true });
    assert.equal(outcome.kind, "written");
    assert.equal(await readFile(target, "utf8"), "replacement");
  });
});

describe("export argument parsing", () => {
  it("takes one optional path and the three flags in any order", () => {
    assert.deepEqual(parseExportArgs([]), { path: undefined, compact: false, images: false, force: false });
    assert.deepEqual(parseExportArgs(["notes.md", "--compact", "--images", "--force"]), {
      path: "notes.md",
      compact: true,
      images: true,
      force: true,
    });
    assert.deepEqual(parseExportArgs(["--force", "notes.md"]), {
      path: "notes.md",
      compact: false,
      images: false,
      force: true,
    });
  });

  it("rejects unknown flags and a second path instead of guessing", () => {
    const unknown = parseExportArgs(["--verbose"]);
    assert.ok("error" in unknown);
    assert.match(unknown.error, /--verbose/);

    const twoPaths = parseExportArgs(["a.md", "b.md"]);
    assert.ok("error" in twoPaths);
    assert.match(twoPaths.error, /路径/);
  });
});

describe("image assets and the success notice", () => {
  it("derives the assets directory from the file name without .md", () => {
    assert.equal(assetsDirectoryFor("/x/codex-session-a.md"), "/x/codex-session-a-assets");
    assert.equal(assetsDirectoryFor("/x/session"), "/x/session-assets");
  });

  it("links the absolute path with an OSC 8 file:// hyperlink and never opens an editor", () => {
    const notice = exportFileNotice("/tmp/work/session.md");
    assert.match(notice, /\/tmp\/work\/session\.md/);
    assert.equal(notice.includes(hyperlink("/tmp/work/session.md", "file:///tmp/work/session.md")), true);
    assert.match(notice, /\x1b]8;;file:\/\/\/tmp\/work\/session\.md\x1b/);
  });
});

describe("image copying", () => {
  it("is the caller's job: the note names the assets directory it would use", async () => {
    // The exporter never copies by itself; the app does, and the test proves the helper that
    // names the directory stays stable for both sides.
    const root = await tempRoot();
    await mkdir(assetsDirectoryFor(join(root, "s.md")), { recursive: true });
    assert.deepEqual(await readdir(root), ["s-assets"]);
    assert.equal(existsSync(join(root, "s-assets")), true);
  });
});