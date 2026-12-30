import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { CodexBackend } from "../src/backend/codex-backend.js";
import { AppServerSupervisor } from "../src/backend/process-supervisor.js";
import type { BackendEvent } from "../src/backend/backend.js";

const fakeCodex = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const tempDirs: string[] = [];
const supervisors: AppServerSupervisor[] = [];

async function openProcessBackend(env: NodeJS.ProcessEnv = {}): Promise<{ backend: CodexBackend; supervisor: AppServerSupervisor }> {
  const dir = await mkdtemp(join(tmpdir(), "codex-tui-backend-"));
  tempDirs.push(dir);
  const supervisor = await AppServerSupervisor.spawn({
    codexBin: fakeCodex,
    cwd: dir,
    logsDir: join(dir, "tui-logs"),
    env: { ...process.env, FAKE_CODEX_PID_FILE: join(dir, "pids.txt"), ...env },
    gracefulExitMs: 500,
  });
  supervisors.push(supervisor);
  const backend = await CodexBackend.open({
    transport: supervisor,
    cwd: dir,
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
    handshakeTimeoutMs: 5_000,
  });
  return { backend, supervisor };
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitForDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isAlive(pid);
}

after(async () => {
  for (const supervisor of supervisors) await supervisor.stop();
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("CodexBackend over a real child process", () => {
  it("opens a thread with paginated history and streams a turn to completion", async () => {
    const { backend, supervisor } = await openProcessBackend({
      FAKE_CODEX_DELTAS: "Streamed |from |the |child.",
      FAKE_CODEX_DELTA_DELAY_MS: "1",
    });
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);
    const spawned = readFileSync(join(tempDirs.at(-1) ?? "", "pids.txt"), "utf8").trim().split("\n");
    assert.equal(spawned.length, 1, "exactly one app-server child is spawned per backend");
    assert.equal(Number(spawned[0]), pid);

    const info = await backend.startThread();
    assert.equal(info.historyMode, "paginated");
    assert.equal(info.model, "gpt-6.3-astra");
    assert.equal(info.approvalPolicy, "on-request");
    assert.equal(info.sandbox, "read-only");
    assert.notEqual(info.threadId.length, 0);

    const events: BackendEvent[] = [];
    backend.onEvent((event) => events.push(event));
    await backend.startTurn({ text: "say hi" });

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (events.some((event) => event.type === "turn-completed")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const deltas = events.filter((event) => event.type === "agent-message-delta");
    const streamed = deltas.map((event) => (event.type === "agent-message-delta" ? event.delta : "")).join("");
    assert.equal(streamed, "Streamed from the child.");

    const userItem = events.find((event) => event.type === "item-started" && event.item.kind === "user-message");
    assert.equal(
      userItem?.type === "item-started" && userItem.item.kind === "user-message" ? userItem.item.text : undefined,
      "say hi",
    );

    const completed = events.find((event) => event.type === "turn-completed");
    assert.equal(completed?.type === "turn-completed" ? completed.status : undefined, "completed");

    await backend.shutdown();
    assert.equal(await waitForDead(pid), true, "the child is reaped on shutdown");
  });

  it("surfaces a startup failure when the binary cannot speak the protocol", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-tui-backend-"));
    tempDirs.push(dir);
    const supervisor = await AppServerSupervisor.spawn({
      codexBin: fileURLToPath(new URL("./fixtures/fake-child.mjs", import.meta.url)),
      cwd: dir,
      logsDir: join(dir, "tui-logs"),
      env: { ...process.env, FAKE_CHILD_IGNORE_STDIN_EOF: "1" },
      gracefulExitMs: 150,
      sigtermGraceMs: 150,
    });
    supervisors.push(supervisor);

    await assert.rejects(
      CodexBackend.open({
        transport: supervisor,
        cwd: dir,
        clientInfo: { name: "codex_pitui", version: "0.0.1" },
        handshakeTimeoutMs: 200,
      }),
      /启动失败/,
    );
    const pid = supervisor.pid;
    assert.ok(pid !== undefined);
    assert.equal(await waitForDead(pid), true, "a failed handshake kills the child");
  });
});