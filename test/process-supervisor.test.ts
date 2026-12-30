import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AppServerSupervisor, killTrackedGroupsSync, type SupervisorExit } from "../src/backend/process-supervisor.js";

const childFixture = fileURLToPath(new URL("./fixtures/fake-child.mjs", import.meta.url));
const tempDirs: string[] = [];
const knownPids = new Set<number>();

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-supervisor-"));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isAlive(pid);
}

async function spawnSupervisor(
  options: {
    logsDir: string;
    env?: NodeJS.ProcessEnv;
    gracefulExitMs?: number;
    sigtermGraceMs?: number;
    sigkillGraceMs?: number;
  },
): Promise<AppServerSupervisor> {
  const supervisor = await AppServerSupervisor.spawn({
    codexBin: childFixture,
    cwd: process.cwd(),
    logsDir: options.logsDir,
    env: { ...process.env, ...options.env },
    gracefulExitMs: options.gracefulExitMs ?? 150,
    sigtermGraceMs: options.sigtermGraceMs ?? 150,
    sigkillGraceMs: options.sigkillGraceMs ?? 150,
  });
  if (supervisor.pid !== undefined) knownPids.add(supervisor.pid);
  return supervisor;
}

async function readPidFile(path: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text !== "") return Number(text.split("\n")[0]);
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`pid file ${path} never appeared`);
}

async function waitForLogContains(path: string, needle: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let content = "";
  while (Date.now() < deadline) {
    try {
      content = readFileSync(path, "utf8");
      if (content.includes(needle)) return content;
    } catch {
      // not created yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return content;
}

after(async () => {
  for (const pid of knownPids) {
    if (!isAlive(pid)) continue;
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
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("AppServerSupervisor lifecycle", () => {
  it("drains stderr into the rolling log while the child is still running", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_STDERR_LINES: "3" } });

    const content = await waitForLogContains(supervisor.logPath, "stderr line 2");
    assert.match(content, /^# spawn /, "the log opens with a spawn header");
    assert.match(content, /stderr line 0/);
    assert.match(content, /stderr line 2/);
    assert.equal(supervisor.logPath.startsWith(logsDir), true);

    await supervisor.stop();
  });

  it("keeps only the newest 20 app-server logs in the directory", async () => {
    const logsDir = await tempDir();
    for (let index = 0; index < 25; index++) {
      const path = join(logsDir, `app-server-${String(index).padStart(3, "0")}.log`);
      writeFileSync(path, "old\n");
      const seconds = (Date.now() - (25 - index) * 1_000) / 1_000;
      await utimes(path, seconds, seconds);
    }

    const supervisor = await spawnSupervisor({ logsDir });
    await supervisor.stop();

    const remaining = (await readdir(logsDir)).filter((name) => name.startsWith("app-server-") && name.endsWith(".log"));
    assert.equal(remaining.length, 20);
    assert.ok(remaining.includes(supervisor.logPath.slice(logsDir.length + 1)), "today's log survived pruning");
  });

  it("spawns exactly `app-server`, never the deprecated -c overrides", async () => {
    const logsDir = await tempDir();
    const dir = await tempDir();
    const argsFile = join(dir, "args.jsonl");
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_ARGS_FILE: argsFile } });

    for (let attempt = 0; attempt < 100 && !existsSync(argsFile); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await supervisor.stop();

    const argv = JSON.parse(readFileSync(argsFile, "utf8").trim()) as string[];
    assert.deepEqual(argv, ["app-server"]);
    assert.equal(argv.includes("-c"), false, "config overrides on the CLI are deprecated");
  });

  it("shuts a cooperative child down by closing stdin", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);

    const exit = await supervisor.stop();

    assert.equal(exit.escalation, "stdin-eof");
    assert.equal(exit.code, 0);
    assert.equal(await waitForDead(pid), true);
    assert.ok(exit.elapsedMs < 150, `stdin EOF was enough (${exit.elapsedMs}ms)`);
  });

  it("escalates to SIGTERM when the child ignores stdin EOF", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_IGNORE_STDIN_EOF: "1" } });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);

    const exit = await supervisor.stop();

    assert.equal(exit.escalation, "sigterm");
    assert.equal(await waitForDead(pid), true);
    assert.ok(exit.elapsedMs >= 150, `waited the stdin grace period (${exit.elapsedMs}ms)`);
  });

  it("escalates to SIGKILL when SIGTERM is ignored, and takes the whole process group down", async () => {
    const logsDir = await tempDir();
    const dir = await tempDir();
    const grandchildPidFile = join(dir, "grandchild.pid");
    const supervisor = await spawnSupervisor({
      logsDir,
      env: {
        FAKE_CHILD_IGNORE_STDIN_EOF: "1",
        FAKE_CHILD_IGNORE_SIGTERM: "1",
        FAKE_CHILD_GRANDCHILD_PID_FILE: grandchildPidFile,
      },
    });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);
    const grandchildPid = await readPidFile(grandchildPidFile);
    knownPids.add(grandchildPid);
    assert.equal(isAlive(grandchildPid), true);

    const exit = await supervisor.stop();

    assert.equal(exit.escalation, "sigkill");
    assert.equal(await waitForDead(pid), true, "the direct child is gone");
    assert.equal(await waitForDead(grandchildPid), true, "grandchildren do not survive a group kill");
  });

  it("reports an unexpected exit and treats a later stop() as already-exited", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_EXIT_AFTER_MS: "80" } });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);

    const exits: SupervisorExit[] = [];
    supervisor.onExit((exit) => exits.push(exit));

    for (let attempt = 0; attempt < 100 && exits.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(exits.length, 1);
    assert.equal(exits[0]?.expected, false, "an exit nobody asked for is unexpected");
    assert.equal(exits[0]?.code, 0);

    const exit = await supervisor.stop();
    assert.equal(exit.escalation, "already-exited");
  });

  it("is idempotent: a second stop() does not signal anything", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir });

    const first = await supervisor.stop();
    const second = await supervisor.stop();

    assert.equal(first.escalation, "stdin-eof");
    assert.equal(second.escalation, "already-exited");
  });

  it("forwards frames written to the child's stdin", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_ECHO_STDIN: "1" } });

    let received = "";
    supervisor.stdout.setEncoding("utf8");
    supervisor.stdout.on("data", (chunk: string) => {
      received += chunk;
    });

    supervisor.write('{"id":1,"method":"initialize"}\n');
    for (let attempt = 0; attempt < 100 && !received.includes("echo:"); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(received.trim(), 'echo:{"id":1,"method":"initialize"}');
    await supervisor.stop();
  });

  it("kills tracked process groups synchronously, as the process-exit fallback does", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({
      logsDir,
      env: { FAKE_CHILD_IGNORE_STDIN_EOF: "1", FAKE_CHILD_IGNORE_SIGTERM: "1" },
    });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);

    killTrackedGroupsSync();

    assert.equal(await waitForDead(pid), true);
    await supervisor.stop();
  });
});

describe("AppServerSupervisor log noise", () => {
  it("logs non-JSON stdout lines handed to it and keeps counting", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir });

    supervisor.logLine("[stdout] not json (1)");
    supervisor.logLine("[stdout] also not json (2)");
    await supervisor.stop();

    const content = readFileSync(supervisor.logPath, "utf8");
    assert.match(content, /\[stdout\] not json \(1\)/);
    assert.match(content, /\[stdout\] also not json \(2\)/);
  });

  it("exposes the stderr tail for startup diagnostics", async () => {
    const logsDir = await tempDir();
    const supervisor = await spawnSupervisor({ logsDir, env: { FAKE_CHILD_STDERR_LINES: "2" } });

    await waitForLogContains(supervisor.logPath, "stderr line 1");
    const tail = supervisor.stderrTail();
    assert.match(tail, /stderr line 0/);
    assert.match(tail, /stderr line 1/);

    await supervisor.stop();
  });
});

describe("supervisor log directory", () => {
  it("creates the log directory on demand", async () => {
    const root = await tempDir();
    const logsDir = join(root, "nested", "tui-logs");
    const supervisor = await spawnSupervisor({ logsDir });
    try {
      assert.deepEqual(readdirSync(root), ["nested"]);
      assert.ok(readdirSync(logsDir).length >= 1);
    } finally {
      await supervisor.stop();
    }
  });
});