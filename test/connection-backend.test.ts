import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexBackend, ConnectionLostError } from "../src/backend/codex-backend.js";
import { FakeClock } from "./helpers/fake-clock.js";
import { FakeTransport } from "./helpers/fake-transport.js";

const CWD = "/tmp/codex-tui-work";

const initResult = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

async function openBackend(options: {
  transport?: FakeTransport;
  clock?: FakeClock;
  onClosed?: (error: Error) => void;
} = {}): Promise<{ transport: FakeTransport; backend: CodexBackend }> {
  const transport = options.transport ?? new FakeTransport();
  const opening = CodexBackend.open({
    transport,
    cwd: CWD,
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.onClosed === undefined ? {} : { onClosed: options.onClosed }),
  });
  transport.server({ id: 0, result: initResult });
  const backend = await opening;
  return { transport, backend };
}

/** Resolution helper: the settled state of a promise, without hanging the test. */
async function outcome<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

describe("backend connection-loss hooks", () => {
  it("rejects every pending client request with the disconnect error", async () => {
    const { backend } = await openBackend();

    const inFlight = backend.request("thread/read", { threadId: "t", includeTurns: false });
    const second = backend.request("model/list", { limit: 1 });
    // Neither request has an answer; the disconnect must settle both, never leave them hanging.
    const reason = new ConnectionLostError("codex app-server connection lost");
    backend.disconnect(reason);

    for (const result of await Promise.all([outcome(inFlight), outcome(second)])) {
      assert.equal(result.ok, false);
      assert.equal((result as { error: unknown }).error, reason);
    }

    const later = await outcome(backend.request("thread/read", { threadId: "t", includeTurns: false }));
    assert.equal(later.ok, false, "requests after the disconnect fail immediately instead of hanging");
  });

  it("notifies the connection owner once when a stdin write fails", async () => {
    const transport = new FakeTransport();
    const closed: Error[] = [];
    const { backend } = await openBackend({
      transport,
      onClosed: (error) => {
        closed.push(error);
      },
    });

    transport.write = () => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    };
    const result = await outcome(backend.request("thread/read", { threadId: "t", includeTurns: false }));

    assert.equal(result.ok, false);
    assert.equal(closed.length, 1);
    assert.match(closed[0]?.message ?? "", /EPIPE/);
  });

  it("supports a per-request timeout for the heartbeat ping", async () => {
    const clock = new FakeClock();
    const { backend } = await openBackend({ clock });

    const ping = outcome(backend.requestWithTimeout("model/list", { limit: 1 }, 8_000));
    clock.advance(8_000);
    const settled = await ping;

    assert.equal(settled.ok, false);
    assert.match(settled.ok ? "" : (settled.error as Error).message, /timed out after 8000ms/);
    assert.equal(backend.pendingRequestCount, 0, "a timed-out ping is removed from the pending table");
  });
});