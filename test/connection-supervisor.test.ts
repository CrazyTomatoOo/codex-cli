import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AppServerSupervisor } from "../src/backend/process-supervisor.js";

const childFixture = fileURLToPath(new URL("./fixtures/fake-child.mjs", import.meta.url));
const tempDirs: string[] = [];
const supervisors: AppServerSupervisor[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-reconnect-supervisor-"));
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

async function spawn(env: NodeJS.ProcessEnv = {}): Promise<AppServerSupervisor> {
  const dir = await tempDir();
  const supervisor = await AppServerSupervisor.spawn({
    codexBin: childFixture,
    cwd: dir,
    logsDir: join(dir, "tui-logs"),
    env: { ...process.env, ...env },
    gracefulExitMs: 500,
  });
  supervisors.push(supervisor);
  return supervisor;
}

after(async () => {
  for (const supervisor of supervisors) await supervisor.stop();
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("supervisor reconnect hooks", () => {
  it("SIGKILLs the whole process group immediately when asked", async () => {
    const supervisor = await spawn();
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);

    supervisor.kill();
    assert.equal(await waitForDead(pid), true, "the direct child is gone");
  });

  it("reports asynchronous stdin write failures so the connection can be re-established", async () => {
    const supervisor = await spawn({ FAKE_CHILD_CLOSE_STDIN: "1" });
    const errors: Error[] = [];
    supervisor.onWriteError((error) => errors.push(error));

    // The child destroyed its stdin; the pipe reports EPIPE on a later write.
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && errors.length === 0) {
      supervisor.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.ok(errors.length > 0, "the write failure reached the listener");
    assert.match(errors[0]?.message ?? "", /EPIPE|ERR_STREAM_DESTROYED|write after end|destroyed/i);
  });
});