import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FakeClock } from "./helpers/fake-clock.js";
import { RpcClient, RpcError, type RpcClientOptions } from "../src/protocol/rpc-client.js";

interface Harness {
  readonly client: RpcClient;
  readonly clock: FakeClock;
  readonly writes: string[];
  frames(): Record<string, unknown>[];
  /** Feeds one server frame (already an object) as a newline-terminated chunk. */
  server(frame: unknown): void;
}

function makeClient(overrides: Partial<RpcClientOptions> = {}, clock: FakeClock = new FakeClock()): Harness {
  const writes: string[] = [];
  const client = new RpcClient({
    write: (line) => writes.push(line),
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
    clock,
    ...overrides,
  });
  return {
    client,
    clock,
    writes,
    frames: () => writes.map((line) => JSON.parse(line) as Record<string, unknown>),
    server: (frame) => client.handleChunk(`${JSON.stringify(frame)}\n`),
  };
}

const initResult = { userAgent: "codex_pitui/0.180.0", codexHome: "/tmp/codex-home", platformFamily: "unix", platformOs: "macos" };

/** Drives a client through a successful handshake. */
async function handshakeOk(harness: Harness): Promise<void> {
  const handshake = harness.client.handshake();
  harness.server({ id: 0, result: initResult });
  await handshake;
}

describe("RpcClient handshake", () => {
  it("sends initialize with id 0 and full capabilities first, and nothing else", () => {
    const { client, writes } = makeClient();
    void client.handshake();

    assert.equal(writes.length, 1);
    const init = JSON.parse(writes[0] ?? "") as Record<string, unknown>;
    assert.equal(init.id, 0);
    assert.equal(init.method, "initialize");
    assert.equal("jsonrpc" in init, false);
    assert.deepEqual((init.params as Record<string, unknown>).clientInfo, {
      name: "codex_pitui",
      title: null,
      version: "0.0.1",
    });
    assert.deepEqual((init.params as Record<string, unknown>).capabilities, {
      experimentalApi: true,
      requestAttestation: false,
      mcpServerOpenaiFormElicitation: false,
      optOutNotificationMethods: [],
    });
    assert.equal(client.state, "initializing");
  });

  it("sends initialized only after the matching response, then allows business requests", async () => {
    const harness = makeClient();
    const handshake = harness.client.handshake();

    assert.equal(harness.writes.length, 1, "initialized is not sent while initialize is unanswered");

    harness.server({ id: 0, result: initResult });
    const result = await handshake;

    assert.equal(result.userAgent, initResult.userAgent);
    assert.equal(harness.client.state, "initialized");
    assert.deepEqual(harness.frames()[1], { method: "initialized" });

    const threadStart = harness.client.request("thread/start", { cwd: "/tmp" });
    const frame = harness.frames()[2] ?? {};
    assert.deepEqual(frame, { id: 1, method: "thread/start", params: { cwd: "/tmp" } });
    assert.equal("jsonrpc" in frame, false);

    harness.server({ id: 1, result: { thread: { id: "th" } } });
    assert.deepEqual(await threadStart, { thread: { id: "th" } });
  });

  it("rejects a business request sent before the handshake starts, without writing it", async () => {
    const { client, writes } = makeClient();

    await assert.rejects(client.request("thread/start", {}), /handshake/i);
    assert.deepEqual(writes, []);
  });

  it("rejects a business request sent while the handshake is in flight", async () => {
    const { client, writes } = makeClient();
    void client.handshake();

    await assert.rejects(client.request("thread/start", {}), /handshake/i);
    assert.equal(writes.length, 1, "only initialize went out");
  });

  it("fails the handshake after the 10s deadline using the injected clock", async () => {
    const { client, clock } = makeClient({ handshakeTimeoutMs: 10_000 });
    const outcome = client.handshake().then(
      () => undefined,
      (error: unknown) => error,
    );

    clock.advance(9_999);
    await Promise.resolve();
    assert.equal(clock.pendingTimers, 1, "still waiting one millisecond before the deadline");

    clock.advance(1);
    const error = await outcome;
    assert.ok(error instanceof Error);
    assert.match(error.message, /timed out/i);
    assert.match(error.message, /10000ms/);
    assert.equal(client.state, "closed");
    assert.equal(clock.pendingTimers, 0, "the deadline timer was cleared");
  });

  it("rejects a second initialize instead of sending a duplicate", async () => {
    const { client, writes } = makeClient();
    void client.handshake();

    await assert.rejects(client.handshake(), /already/i);
    assert.equal(writes.length, 1);
  });
});

describe("RpcClient routing", () => {
  it("keeps a server request on id 0 and a client request on id 0 apart", async () => {
    const harness = makeClient();
    const approvals: { method: string; params: unknown }[] = [];
    harness.client.onServerRequest((request) => {
      approvals.push({ method: request.method, params: request.params });
      return { decision: "decline" };
    });

    const handshake = harness.client.handshake();
    harness.server({
      method: "item/commandExecution/requestApproval",
      id: 0,
      params: { threadId: "th", turnId: "tu", itemId: "it", command: "rm -rf /" },
    });

    assert.equal(approvals.length, 1);
    assert.deepEqual(approvals[0]?.params, { threadId: "th", turnId: "tu", itemId: "it", command: "rm -rf /" });
    assert.deepEqual(harness.frames()[1], { id: 0, result: { decision: "decline" } });
    assert.equal(harness.client.state, "initializing", "the approval reply did not settle our initialize");

    harness.server({ id: 0, result: initResult });
    assert.equal((await handshake).platformOs, "macos");
  });

  it("accepts responses with extra top-level fields and extra result fields", async () => {
    const harness = makeClient();
    const handshake = harness.client.handshake();
    harness.server({ id: 0, result: { ...initResult, schemaVersion: 99 }, emittedAtMs: 1_798_641_463_267 });
    const init = await handshake;
    assert.equal((init as { schemaVersion?: number }).schemaVersion, 99);

    const request = harness.client.request("thread/start", {});
    harness.server({
      id: 1,
      result: { thread: { id: "th" }, model: "gpt-x", brandNewField: true },
      emittedAtMs: 1_798_641_463_300,
    });
    const response = (await request) as Record<string, unknown>;
    assert.equal(response.model, "gpt-x");
    assert.equal(response.brandNewField, true);
  });

  it("rejects the request promise with the server error, keeping code, message and data", async () => {
    const harness = makeClient();
    await handshakeOk(harness);

    const request = harness.client.request("thread/start", {});
    harness.server({ id: 1, error: { code: -32600, message: "Invalid request", data: { reason: "x" } } });

    await assert.rejects(request, (error: unknown) => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.code, -32600);
      assert.equal(error.message, "Invalid request");
      assert.deepEqual(error.data, { reason: "x" });
      return true;
    });
  });

  it("delivers notifications before and after the handshake and keeps emittedAtMs", async () => {
    const harness = makeClient();
    const seen: { method: string; params: unknown; emittedAtMs?: number }[] = [];
    harness.client.onNotification((notification) => seen.push(notification));

    harness.server({ method: "remoteControl/status/changed", params: { status: "disabled" }, emittedAtMs: 7 });
    assert.deepEqual(seen, [{ method: "remoteControl/status/changed", params: { status: "disabled" }, emittedAtMs: 7 }]);

    await handshakeOk(harness);
    harness.server({ method: "turn/started", params: { threadId: "th" } });
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.method, "turn/started");
  });

  it("reports frames that are neither request, response nor notification without throwing", async () => {
    const harness = makeClient();
    const violations: string[] = [];
    harness.client.onProtocolViolation((message) => violations.push(message));

    assert.doesNotThrow(() => {
      harness.client.handleChunk('42\n{"foo":1}\n{"id":99,"result":{}}\n');
    });
    assert.equal(violations.length, 3);
  });

  it("counts and reports non-JSON lines instead of failing", () => {
    const reported: { line: string; error: string; count: number }[] = [];
    const harness = makeClient({
      onInvalidLine: (line, error, count) => reported.push({ line, error, count }),
    });

    harness.client.handleChunk("this is not json\n");
    harness.client.handleChunk("neither is this\n");

    assert.equal(harness.client.invalidLineCount, 2);
    assert.deepEqual(
      reported.map((entry) => [entry.line, entry.count]),
      [
        ["this is not json", 1],
        ["neither is this", 2],
      ],
    );
    assert.ok((reported[0]?.error.length ?? 0) > 0);
  });
});

describe("RpcClient timeout and close", () => {
  it("times out an unanswered request", async () => {
    const clock = new FakeClock();
    const harness = makeClient({ requestTimeoutMs: 30_000 }, clock);
    await handshakeOk(harness);

    const outcome = harness.client.request("thread/start", {}).then(
      () => undefined,
      (error: unknown) => error,
    );
    harness.clock.advance(29_999);
    await Promise.resolve();
    assert.equal(harness.clock.pendingTimers, 1);

    harness.clock.advance(1);
    const error = await outcome;
    assert.ok(error instanceof Error);
    assert.match(error.message, /thread\/start.*timed out/i);
  });

  it("rejects every pending request when the connection closes", async () => {
    const harness = makeClient();
    await handshakeOk(harness);

    const first = harness.client.request("thread/start", {});
    const second = harness.client.request("turn/start", {});
    harness.client.close(new Error("backend exited"));

    await assert.rejects(first, /backend exited/);
    await assert.rejects(second, /backend exited/);
    assert.equal(harness.client.state, "closed");
    await assert.rejects(harness.client.request("thread/start", {}), /backend exited/);
  });

  it("answers an unhandled server request with a JSON-RPC error envelope, never jsonrpc 2.0", () => {
    const harness = makeClient();
    harness.server({ method: "item/tool/requestUserInput", id: 4, params: {} });

    const reply = harness.frames().at(-1);
    assert.deepEqual(Object.keys(reply ?? {}).sort(), ["error", "id"]);
    assert.equal(reply?.id, 4);
    assert.equal((reply?.error as { code?: number }).code, -32601);
    assert.equal("jsonrpc" in (reply ?? {}), false);
  });
});