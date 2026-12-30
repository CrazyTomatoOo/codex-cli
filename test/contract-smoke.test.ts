import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { v2 } from "../src/protocol/generated/index.js";
import { CodexBackend, type BackendTransport } from "../src/backend/codex-backend.js";
import { AppServerSupervisor } from "../src/backend/process-supervisor.js";
import { evaluateCodexVersion, probeCodexVersion } from "../src/backend/version-gate.js";

/**
 * Contract smoke against the real `codex app-server` (0.180.x), no model call involved.
 *
 * Proves the wire contract the TUI depends on: handshake order, a `thread/start` whose
 * effective configuration reflects the request, working pagination, and — the part that is
 * easy to get wrong — that a clean shutdown leaves **no** process behind, grandchildren
 * included. Uses an isolated `$CODEX_HOME`, never the user's.
 */

const codexBin = process.env.CODEX_BIN ?? "codex";
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitForGroupGone(pgid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(-pgid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(-pgid);
}

const tempDirs: string[] = [];
const cleanup: (() => Promise<unknown>)[] = [];

after(async () => {
  for (const fn of cleanup) await fn().catch(() => undefined);
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe("real codex app-server contract", () => {
  it("handshakes, opens a paginated thread, lists threads and reaps the process group", { timeout: 120_000 }, async (t) => {
    const probe = await probeCodexVersion(codexBin, { timeoutMs: 10_000 });
    const gate = evaluateCodexVersion(probe);
    if (probe.status !== "ok" || !gate.ok) {
      t.skip(`codex >= 0.180.0 is not available on PATH (${probe.status}${probe.version ? ` ${probe.version}` : ""})`);
      return;
    }

    const root = await mkdtemp(join(tmpdir(), "codex-tui-contract-"));
    tempDirs.push(root);
    const codexHome = join(root, "codex-home");
    const workDir = join(root, "work");
    await mkdir(codexHome, { recursive: true });
    await mkdir(workDir, { recursive: true });

    const supervisor = await AppServerSupervisor.spawn({
      codexBin,
      cwd: workDir,
      logsDir: join(root, "tui-logs"),
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    cleanup.push(() => supervisor.stop());
    const pid = supervisor.pid;
    assert.ok(pid !== undefined, "the child process has a pid");

    // Record outbound frames while forwarding them, so the smoke can assert the request
    // shape (plan tool enabled) as well as the response.
    const outbound: Record<string, unknown>[] = [];
    const transport: BackendTransport = {
      logPath: supervisor.logPath,
      stdout: supervisor.stdout,
      write: (line) => {
        try {
          outbound.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // outbound frames are always valid JSON; keep forwarding regardless.
        }
        supervisor.write(line);
      },
      stop: () => supervisor.stop(),
      onExit: (listener) => supervisor.onExit(listener),
      logLine: (text) => supervisor.logLine(text),
      stderrTail: () => supervisor.stderrTail(),
    };

    let backend: CodexBackend | undefined;
    try {
      backend = await CodexBackend.open({
        transport,
        cwd: workDir,
        clientInfo: { name: "codex_pitui", version: "0.0.1" },
        handshakeTimeoutMs: 15_000,
      });

      const methods = outbound.map((frame) => frame.method);
      assert.deepEqual(methods.slice(0, 2), ["initialize", "initialized"], "strict handshake order");
      assert.equal("jsonrpc" in (outbound[0] ?? {}), false, "client frames omit jsonrpc");

      assert.equal(
        backend.initializeResult?.codexHome,
        await realpath(codexHome),
        "the server runs against the isolated CODEX_HOME",
      );

      const info = await backend.startThread();
      assert.ok(info.threadId.length > 0);
      assert.equal(info.historyMode, "paginated", "the server kept the paginated history mode");
      assert.ok(info.model !== null && info.model.length > 0, "the effective model is backfilled");
      assert.ok(info.approvalPolicy !== null, "the effective approval policy is backfilled");
      assert.ok(info.sandbox !== null, "the effective sandbox is backfilled");

      const startFrame = outbound.find((frame) => frame.method === "thread/start");
      assert.deepEqual(startFrame?.params, {
        cwd: workDir,
        config: { "tools.update_plan.enabled": true },
        historyMode: "paginated",
        ephemeral: false,
      });

      const listing = await backend.request<{ data?: unknown[]; nextCursor?: string | null }>("thread/list", {
        limit: 10,
        sortKey: "updated_at",
        sortDirection: "desc",
        useStateDbOnly: true,
      });
      // A brand-new, turn-less thread is not indexed for listing (measured: the page comes
      // back empty), so the contract asserted here is the page itself, which is what
      // `/resume` (ticket #18) consumes. The response also carries an extra `readStates`
      // field, proving the superset parsing the spec requires.
      assert.ok(Array.isArray(listing.data), "thread/list returns a page");
      assert.ok("nextCursor" in listing, "the pagination cursor field is present");

      // The vendored types must accept the real request shape (compile-time contract).
      const params: v2.ThreadStartParams = { cwd: workDir, historyMode: "paginated", ephemeral: false };
      assert.equal(params.historyMode, "paginated");
    } finally {
      await backend?.shutdown();
      if (backend === undefined) await supervisor.stop();
    }

    assert.equal(await waitForGroupGone(pid), true, "no app-server process (or grandchild) survives");
  });
});