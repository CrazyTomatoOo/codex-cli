import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Best-effort git branch for the footer, without spawning `git` (the footer must never cost
 * a process per frame and the TUI already rejects spawning outside the supervisor).
 *
 * Handles normal checkouts (`.git` directory), worktrees (`.git` file with `gitdir:`) and
 * detached HEADs (returns `null` rather than a bare sha).
 */
export async function readGitBranch(startDirectory: string): Promise<string | null> {
  let directory = resolve(startDirectory);

  for (;;) {
    const gitEntry = join(directory, ".git");
    const head = await readHead(gitEntry);
    if (head !== undefined) return head;

    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function readHead(gitEntry: string): Promise<string | null | undefined> {
  let info;
  try {
    info = await stat(gitEntry);
  } catch {
    return undefined;
  }

  let headPath: string;
  if (info.isDirectory()) {
    headPath = join(gitEntry, "HEAD");
  } else {
    // Worktree / submodule: the file contains `gitdir: <path>`.
    const pointer = (await readFile(gitEntry, "utf8").catch(() => "")).trim();
    const match = /^gitdir:\s*(.+)$/.exec(pointer);
    if (!match?.[1]) return null;
    const target = isAbsolute(match[1]) ? match[1] : resolve(dirname(gitEntry), match[1]);
    headPath = join(target, "HEAD");
  }

  const head = (await readFile(headPath, "utf8").catch(() => "")).trim();
  if (head === "") return null;

  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  return ref?.[1] ?? null;
}