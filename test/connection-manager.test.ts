import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ConnectionManager,
  type ConnectionEvent,
  type ConnectionStatus,
  type RestoreContext,
} from "../src/backend/connection-manager.js";
import { ConnectionLostError, type BackendEvent } from "../src/backend/backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { ScriptedTransportFactory } from "./helpers/scripted-transport.js";

const CWD = "/tmp/codex-tui-work";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Harness {
  readonly clock: FakeClock;
  readonly factory: ScriptedTransportFactory;
  readonly manager: ConnectionManager;
  readonly states: { status: ConnectionStatus; previous: string }[];
  readonly reconnected: number[];
  readonly restoreCalls: RestoreContext[];
}

async function makeManager(
  options: {
    restore?: (context: RestoreContext) => Promise<void>;
    heartbeat?: { intervalMs: number; timeoutMs: number };
  } = {},
): Promise<Harness> {
  const clock = new FakeClock(1_000_000);
  const factory = new ScriptedTransportFactory(clock);
  const states: { status: ConnectionStatus; previous: string }[] = [];
  const reconnected: number[] = [];
  const restoreCalls: RestoreContext[] = [];

  const manager = await ConnectionManager.open({
    clock,
    transportFactory: factory.create,
    backendOptions: { cwd: CWD, clientInfo: { name: "codex_pitui", version: "0.0.1" } },
    heartbeatIntervalMs: options.heartbeat?.intervalMs ?? 15_000,
    heartbeatTimeoutMs: options.heartbeat?.timeoutMs ?? 8_000,
  });
  manager.onConnectionEvent((event: ConnectionEvent) => {
    if (event.type === "state") states.push({ status: event.status, previous: event.previous });
    if (event.type === "reconnected") reconnected.push(event.epoch);
  });
  manager.setRestoreHandler(async (context) => {
    restoreCalls.push(context);
    await options.restore?.(context);
  });
  return { clock, factory, manager, states, reconnected, restoreCalls };
}

async function failReconnects(harness: Harness, count = 5): Promise<void> {
  harness.factory.failSpawn = new Error("spawn refused");
  for (let index = 0; index < count; index++) {
    const delay = [1_000, 2_000, 4_000, 8_000, 16_000][index] ?? 16_000;
    harness.clock.advance(delay);
    await flush();
  }
}

describe("connection manager state machine", () => {
  it("starts connected at epoch 1 and re-emits backend events", async () => {
    const harness = await makeManager();
    assert.equal(harness.manager.state, "connected");
    assert.equal(harness.manager.connectionEpoch, 1);
    assert.equal(harness.factory.spawnCalls, 1);

    const events: BackendEvent[] = [];
    harness.manager.onEvent((event) => events.push(event));
    harness.factory.current.server({ method: "warning", params: { message: "hello" } });
    assert.equal(events.at(-1)?.type, "warning");

    await harness.manager.shutdown();
  });

  it("enters reconnecting immediately on child exit, kills the old group and rejects pending requests", async () => {
    const harness = await makeManager();
    const pending = harness.manager.request("thread/read", { threadId: "t", includeTurns: false });

    harness.factory.current.emitExit({ code: null, signal: "SIGKILL", expected: false });

    assert.equal(harness.manager.state, "reconnecting");
    assert.equal(harness.factory.transports[0]?.killCalls, 1, "the old process group is SIGKILLed");
    await assert.rejects(pending, (error: unknown) => error instanceof ConnectionLostError);

    harness.clock.advance(1_000);
    await flush();

    assert.equal(harness.factory.spawnCalls, 2, "the first retry spawns exactly one new child");
    assert.equal(harness.manager.state, "connected");
    assert.equal(harness.manager.connectionEpoch, 2);
    assert.equal(harness.restoreCalls.length, 1, "session restore runs after the handshake");
    assert.equal(harness.restoreCalls[0]?.epoch, 2);
    assert.deepEqual(harness.reconnected, [2]);

    await harness.manager.shutdown();
  });

  it("follows the 1,2,4,8,16s backoff and settles in offline-error after five failures", async () => {
    const harness = await makeManager();
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });
    await failReconnects(harness, 5);

    assert.equal(harness.manager.state, "offline-error");
    assert.equal(harness.manager.status.offlineReason, "exhausted");
    assert.equal(harness.factory.spawnCalls, 6, "initial child plus five attempts");
    const exitAt = 1_000_000;
    assert.deepEqual(
      harness.factory.spawnTimes.slice(1),
      [exitAt + 1_000, exitAt + 3_000, exitAt + 7_000, exitAt + 15_000, exitAt + 31_000],
    );
    assert.equal(harness.manager.status.attempt, 5);

    await harness.manager.shutdown();
  });

  it("retries immediately during backoff without ever spawning two children", async () => {
    const harness = await makeManager();
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });
    assert.equal(harness.manager.state, "reconnecting");

    // The retry-now button fires while the 1s backoff sleep is pending.
    harness.factory.autoInitialize = false;
    harness.manager.reconnectNow();
    await flush();
    assert.equal(harness.factory.spawnCalls, 2, "one immediate attempt, no extra child");

    // A second click while the handshake is in flight is debounced.
    const transport = harness.factory.current;
    harness.manager.reconnectNow();
    harness.manager.reconnectNow();
    await flush();
    assert.equal(harness.factory.spawnCalls, 2, "no concurrent spawn while handshaking");

    harness.clock.advance(10_000);
    await flush();
    assert.equal(transport.killCalls, 1, "a handshake timeout kills the failed child");
    assert.equal(harness.manager.status.phase, "waiting");
    assert.equal(harness.manager.status.attempt, 2);

    await harness.manager.shutdown();
  });

  it("stop-reconnecting enters offline-error immediately and cancels the retry", async () => {
    const harness = await makeManager();
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });
    harness.manager.stopReconnecting();

    assert.equal(harness.manager.state, "offline-error");
    assert.equal(harness.manager.status.offlineReason, "stopped");
    harness.clock.advance(60_000);
    await flush();
    assert.equal(harness.factory.spawnCalls, 1, "no automatic attempt after stopping");

    await harness.manager.shutdown();
  });

  it("a manual reconnect after stopping mid-handshake starts fresh and the stale attempt cannot win", async () => {
    const harness = await makeManager();
    harness.factory.autoInitialize = false;
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });
    harness.clock.advance(1_000);
    await flush();
    assert.equal(harness.manager.status.phase, "handshaking");
    const stale = harness.factory.current;

    harness.manager.stopReconnecting();
    assert.equal(harness.manager.state, "offline-error");
    assert.equal(stale.killCalls, 1, "the in-flight attempt's child is reaped");

    harness.factory.autoInitialize = true;
    harness.manager.reconnectNow();
    await flush();
    assert.equal(harness.manager.state, "connected", "the manual attempt succeeds");
    assert.equal(harness.factory.spawnCalls, 3);

    // The stale handshake times out later; it must not tear down the live connection.
    harness.clock.advance(10_000);
    await flush();
    assert.equal(harness.manager.state, "connected");
    assert.equal(harness.factory.spawnCalls, 3);

    await harness.manager.shutdown();
  });

  it("manual reconnect from offline starts attempt 1 immediately and continues the remaining backoff", async () => {
    const harness = await makeManager();
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });
    await failReconnects(harness, 5);
    assert.equal(harness.manager.state, "offline-error");

    harness.factory.failSpawn = new Error("still down");
    const offlineAt = harness.clock.now();
    harness.manager.reconnectNow();
    await flush();
    assert.equal(harness.factory.spawnTimes.at(-1), offlineAt, "manual reconnect waits for no backoff");

    harness.factory.failSpawn = undefined;
    harness.clock.advance(2_000);
    await flush();
    assert.equal(harness.factory.spawnTimes.at(-1), offlineAt + 2_000, "remaining sequence continues at 2s");
    assert.equal(harness.manager.state, "connected");

    await harness.manager.shutdown();
  });

  it("declares a zombie only after two consecutive ping timeouts and reconnects", async () => {
    const harness = await makeManager({ heartbeat: { intervalMs: 15_000, timeoutMs: 8_000 } });

    harness.clock.advance(15_000);
    await flush();
    const ping = JSON.parse(harness.factory.current.writes.at(-1) ?? "{}") as Record<string, unknown>;
    assert.equal(ping.method, "model/list", "no thread yet: the cheap read-only fallback");
    assert.deepEqual(ping.params, { limit: 1 });

    harness.clock.advance(8_000);
    await flush();
    assert.equal(harness.manager.state, "connected", "one timeout is not a zombie");

    harness.clock.advance(7_000);
    await flush();
    harness.clock.advance(8_000);
    await flush();
    assert.equal(harness.manager.state, "reconnecting", "two consecutive timeouts mean a zombie");

    await harness.manager.shutdown();
  });

  it("ignores traffic while a ping is unanswered (the ping itself is the only liveness signal)", async () => {
    const harness = await makeManager({ heartbeat: { intervalMs: 15_000, timeoutMs: 8_000 } });
    harness.clock.advance(15_000);
    await flush();
    assert.equal(harness.manager.state, "connected");

    // A business notification arrives while the ping hangs: it must not reset the counter.
    harness.factory.current.server({ method: "thread/status/changed", params: { threadId: "t", status: { type: "active" } } });
    harness.clock.advance(8_000);
    await flush();
    harness.clock.advance(7_000);
    await flush();
    harness.clock.advance(8_000);
    await flush();
    assert.equal(harness.manager.state, "reconnecting");

    await harness.manager.shutdown();
  });

  it("pings thread/read includeTurns:false once a thread exists", async () => {
    const harness = await makeManager({ heartbeat: { intervalMs: 15_000, timeoutMs: 8_000 } });
    const starting = harness.manager.startThread();
    const request = JSON.parse(harness.factory.current.writes.at(-1) ?? "{}") as { id?: number };
    harness.factory.current.server({
      id: request.id,
      result: {
        thread: { id: "01a2c761-9004-7892-bd68-22997978cdaa", historyMode: "paginated", turns: [] },
        model: "gpt-6.3-astra",
        cwd: CWD,
        approvalPolicy: "on-request",
        sandbox: { type: "readOnly" },
      },
    });
    await starting;

    harness.clock.advance(15_000);
    await flush();
    const ping = JSON.parse(harness.factory.current.writes.at(-1) ?? "{}") as Record<string, unknown>;
    assert.equal(ping.method, "thread/read");
    assert.deepEqual(ping.params, { threadId: "01a2c761-9004-7892-bd68-22997978cdaa", includeTurns: false });

    await harness.manager.shutdown();
  });

  it("ignores a late exit and late frames from an old epoch", async () => {
    const harness = await makeManager();
    const old = harness.factory.current;
    old.emitExit({ code: 1, signal: null, expected: false });
    harness.clock.advance(1_000);
    await flush();
    assert.equal(harness.manager.state, "connected");
    const spawns = harness.factory.spawnCalls;

    // The old child's exit (again), a late stdout frame and an old response all arrive.
    old.emitExit({ code: null, signal: "SIGKILL", expected: false });
    old.server({ id: 0, result: { late: true } });
    await flush();

    assert.equal(harness.manager.state, "connected", "no duplicate reconnect cycle");
    assert.equal(harness.factory.spawnCalls, spawns);
    assert.equal(harness.factory.current.killCalls, 0, "the live child is never killed by stale traffic");

    await harness.manager.shutdown();
  });

  it("stays connected for business failures and rate limiting (never restarts the child)", async () => {
    const harness = await makeManager();
    const transport = harness.factory.current;

    transport.server({
      method: "error",
      params: {
        error: { message: "rate limited", codexErrorInfo: "rateLimitExceeded" },
        willRetry: false,
        threadId: "t",
        turnId: "turn-1",
      },
    });
    transport.server({
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "turn-1", status: "failed", error: { message: "rate limited" }, items: [] } },
    });
    await flush();

    assert.equal(harness.manager.state, "connected");
    assert.equal(transport.killCalls, 0);
    assert.equal(harness.factory.spawnCalls, 1);

    await harness.manager.shutdown();
  });

  it("does not let an old-epoch response settle a new-epoch request with the same id", async () => {
    const harness = await makeManager();
    const old = harness.factory.current;
    const first = harness.manager.request("thread/read", { threadId: "t" }).catch(() => undefined);
    const oldId = (JSON.parse(old.writes.at(-1) ?? "{}") as { id: number }).id;
    old.emitExit({ code: 1, signal: null, expected: false });
    await first;

    harness.clock.advance(1_000);
    await flush();
    const current = harness.factory.current;
    let settled = false;
    const second = harness.manager
      .request("thread/read", { threadId: "t" })
      .then(() => {
        settled = true;
      })
      .catch(() => undefined);
    const requestFrame = current.frames().find((frame) => frame.method === "thread/read");
    const newId = (requestFrame as { id: number } | undefined)?.id;
    assert.ok(newId !== undefined, "the new epoch wrote its request");
    assert.equal(newId, oldId, "both epochs start their request ids at zero");

    old.server({ id: oldId, result: { fromOldEpoch: true } });
    await flush();
    assert.equal(settled, false, "a late old-epoch response is ignored");

    current.server({ id: newId, result: { fromNewEpoch: true } });
    await second;
    assert.equal(settled, true);

    await harness.manager.shutdown();
  });

  it("treats a stdin write error as a disconnect", async () => {
    const harness = await makeManager();
    harness.factory.current.emitWriteError(new Error("write EPIPE"));
    assert.equal(harness.manager.state, "reconnecting");
    harness.manager.stopReconnecting();

    await harness.manager.shutdown();
  });

  it("treats a stdout end and a stdout error as disconnects", async () => {
    const ended = await makeManager();
    ended.factory.current.emitStdoutEnd();
    await flush();
    assert.equal(ended.manager.state, "reconnecting");
    await ended.manager.shutdown();

    const errored = await makeManager();
    errored.factory.current.emitStdoutError(new Error("read ECONNRESET"));
    await flush();
    assert.equal(errored.manager.state, "reconnecting");
    await errored.manager.shutdown();
  });

  it("counts a failed restore as a failed attempt and retries the next backoff", async () => {
    let attempts = 0;
    const harness = await makeManager({
      restore: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("resume timed out");
      },
    });
    harness.factory.current.emitExit({ code: 1, signal: null, expected: false });

    harness.clock.advance(1_000);
    await flush();
    assert.equal(harness.manager.state, "reconnecting");
    assert.equal(harness.manager.status.phase, "waiting");
    assert.equal(harness.manager.status.attempt, 2);

    harness.clock.advance(2_000);
    await flush();
    assert.equal(harness.manager.state, "connected");
    assert.equal(harness.restoreCalls.length, 2);

    await harness.manager.shutdown();
  });

  it("does not reconnect after an intentional shutdown", async () => {
    const harness = await makeManager();
    const transport = harness.factory.current;
    await harness.manager.shutdown();
    transport.emitExit({ code: 0, signal: null, expected: true });
    harness.clock.advance(60_000);
    await flush();
    assert.equal(harness.factory.spawnCalls, 1);
  });
});
