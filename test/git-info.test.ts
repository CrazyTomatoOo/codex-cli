import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readGitBranch } from "../src/git-info.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-git-"));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("readGitBranch", () => {
  it("reads the branch from a repository's .git/HEAD", async () => {
    const repo = await tempDir();
    await mkdir(join(repo, ".git"));
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/ticket/15-skeleton\n");
    const deep = join(repo, "src", "nested");
    await mkdir(deep, { recursive: true });

    assert.equal(await readGitBranch(deep), "ticket/15-skeleton");
  });

  it("follows a worktree-style .git file pointing at the real gitdir", async () => {
    const root = await tempDir();
    const gitdir = join(root, "worktrees", "t15");
    await mkdir(gitdir, { recursive: true });
    await writeFile(join(gitdir, "HEAD"), "ref: refs/heads/feature-x\n");
    const worktree = join(root, "checkout");
    await mkdir(worktree);
    await writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`);

    assert.equal(await readGitBranch(worktree), "feature-x");
  });

  it("returns null for a detached HEAD and outside a repository", async () => {
    const repo = await tempDir();
    await mkdir(join(repo, ".git"));
    await writeFile(join(repo, ".git", "HEAD"), `${"a".repeat(40)}\n`);
    assert.equal(await readGitBranch(repo), null);

    const plain = await tempDir();
    assert.equal(await readGitBranch(plain), null);
  });
});