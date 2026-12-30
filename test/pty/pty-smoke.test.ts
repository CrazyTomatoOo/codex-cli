import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * End-to-end smoke through a real PTY: the **built** CLI, a scripted `codex` binary, actual
 * keystrokes. Verifies what a mock terminal cannot: raw-mode startup, alt-screen bytes,
 * input delivery through a tty, and that quitting leaves no child behind.
 *
 * Skips (never fails) when the machine offers no PTY facility or the build is missing.
 * Run with `npm run test:pty`.
 */

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cliPath = join(repoRoot, "dist", "cli.js");
const fakeCodex = join(repoRoot, "test", "fixtures", "fake-codex.mjs");
const ptyRunner = join(repoRoot, "test", "fixtures", "pty-run.py");

const tempDirs: string[] = [];
const livePids = new Set<number>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-tui-pty-"));
  tempDirs.push(dir);
  return dir;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

function hasPtyFacility(): boolean {
  const probe = spawnSync("python3", ["-c", "import pty, select; print('ok')"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.includes("ok");
}

after(() => {
  for (const pid of livePids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("built CLI over a real PTY", () => {
  it("starts, streams a turn and quits with /quit leaving no orphan", { timeout: 120_000 }, async (t) => {
    if (!existsSync(cliPath)) {
      t.skip("dist/cli.js is missing — run `npm run build` (the test:pty script does it)");
      return;
    }
    if (!hasPtyFacility()) {
      t.skip("no PTY facility (python3 with the pty module) available");
      return;
    }

    const root = tempDir();
    const pidFile = join(root, "pids.txt");
    const child = spawn(
      "python3",
      [ptyRunner, process.execPath, cliPath, "--codex-bin", fakeCodex],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          CODEX_HOME: root,
          FAKE_CODEX_PID_FILE: pidFile,
          FAKE_CODEX_DELTAS: "Hello |from |the PTY.",
          FAKE_CODEX_DELTA_DELAY_MS: "15",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    if (child.pid !== undefined) livePids.add(child.pid);

    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });

    const waitFor = async (needle: string, timeoutMs = 30_000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (output.includes(needle)) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return output.includes(needle);
    };

    try {
      assert.equal(await waitFor("\x1b[?1049h"), true, "the alternate screen is entered");
      await new Promise((resolve) => setTimeout(resolve, 500));

      child.stdin.write("hello");
      await new Promise((resolve) => setTimeout(resolve, 100));
      child.stdin.write("\r");

      assert.equal(await waitFor("from the PTY"), true, "the streamed answer is painted on the tty");
      await new Promise((resolve) => setTimeout(resolve, 150));

      child.stdin.write("/quit");
      await new Promise((resolve) => setTimeout(resolve, 100));
      child.stdin.write("\r");

      const exit = await exited;
      assert.equal(exit.code, 0, `clean exit code (signal=${String(exit.signal)})`);
      assert.equal(output.includes("\x1b[?1049l"), true, "the alternate screen is left");
      assert.equal(output.includes("\x1b[?25h"), true, "the cursor is restored");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }

    const pids = readFileSync(pidFile, "utf8")
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    assert.ok(pids.length >= 2, "the version probe and the app-server child both ran");
    for (const pid of pids) {
      if (!isAlive(pid)) continue;
      livePids.add(pid);
      assert.equal(await waitForDead(pid), true, `backend pid ${pid} did not survive the quit`);
    }
  });
});