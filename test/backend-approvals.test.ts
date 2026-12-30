import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexBackend } from "../src/backend/codex-backend.js";
import type { BackendEvent } from "../src/backend/backend.js";
import { FakeTransport } from "./helpers/fake-transport.js";

/**
 * The backend half of the approvals slice (`interaction-approvals-steer.md` §1/§3):
 * server requests surface as domain events with a promise that is answered later, ids stay
 * strictly request ids, and nothing ever hangs — unknown or legacy methods decline safely.
 */

const CWD = "/tmp/codex-tui-work";
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const THREAD_ID = "01a2c761-9004-7892-bd68-22997978cdaa";

const initResult = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

async function openBackend(): Promise<{
  transport: FakeTransport;
  backend: CodexBackend;
  events: BackendEvent[];
}> {
  const transport = new FakeTransport();
  const opening = CodexBackend.open({
    transport,
    cwd: CWD,
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
  });
  transport.server({ id: 0, result: initResult });
  const backend = await opening;
  const events: BackendEvent[] = [];
  backend.onEvent((event) => events.push(event));
  return { transport, backend, events };
}

function approvalParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "command",
    threadId: THREAD_ID,
    turnId: "turn-1",
    itemId: "item-1",
    startedAtMs: 1_700_000_000_000,
    environmentId: null,
    command: "git status --short",
    cwd: CWD,
    reason: null,
    ...overrides,
  };
}

describe("CodexBackend approval dispatch", () => {
  it("surfaces a command approval as a domain event keyed by the request id and waits for the answer", async () => {
    const { transport, backend, events } = await openBackend();
    const params = approvalParams();

    transport.server({ method: "item/commandExecution/requestApproval", id: 0, params });

    assert.deepEqual(events, [
      {
        type: "approval-request",
        method: "item/commandExecution/requestApproval",
        requestId: 0,
        kind: "command",
        threadId: THREAD_ID,
        turnId: "turn-1",
        itemId: "item-1",
        params,
      },
    ]);
    assert.equal(transport.frames().filter((frame) => frame.id === 0 && "result" in frame).length, 0);

    backend.answerServerRequest(0, { decision: "accept" });
    await flush();
    assert.deepEqual(transport.lastFrame(), { id: 0, result: { decision: "accept" } });
  });

  it("classifies file-change and permissions approvals and passes their params verbatim", async () => {
    const { transport, events } = await openBackend();
    const fileParams = { threadId: THREAD_ID, turnId: "turn-1", itemId: "item-2", startedAtMs: 1, grantRoot: "/repo" };
    const permissionParams = {
      threadId: THREAD_ID,
      turnId: "turn-1",
      itemId: "item-3",
      environmentId: null,
      startedAtMs: 1,
      cwd: CWD,
      reason: "need network",
      permissions: { network: { enabled: true }, fileSystem: { read: ["/a"], write: ["/b"] } },
    };

    transport.server({ method: "item/fileChange/requestApproval", id: 1, params: fileParams });
    transport.server({ method: "item/permissions/requestApproval", id: 2, params: permissionParams });

    assert.deepEqual(
      events.map((event) => [event.type, "kind" in event ? event.kind : undefined, "requestId" in event ? event.requestId : undefined]),
      [
        ["approval-request", "file-change", 1],
        ["approval-request", "permissions", 2],
      ],
    );
    assert.deepEqual((events[0] as { params: unknown }).params, fileParams);
    assert.deepEqual((events[1] as { params: unknown }).params, permissionParams);
  });

  it("is idempotent when the same request is answered twice", async () => {
    const { transport, backend } = await openBackend();
    transport.server({ method: "item/commandExecution/requestApproval", id: 4, params: approvalParams() });

    backend.answerServerRequest(4, { decision: "decline" });
    backend.answerServerRequest(4, { decision: "accept" });
    await flush();

    const replies = transport.frames().filter((frame) => frame.id === 4 && "result" in frame);
    assert.deepEqual(replies, [{ id: 4, result: { decision: "decline" } }]);
  });

  it("writes no frame when the request is settled locally (disconnect cleanup)", async () => {
    const { transport, backend } = await openBackend();
    transport.server({ method: "item/commandExecution/requestApproval", id: 5, params: approvalParams() });
    const before = transport.frames().length;

    backend.abandonServerRequest(5);
    backend.answerServerRequest(5, { decision: "accept" });
    await flush();

    assert.equal(transport.frames().length, before);
  });

  it("maps serverRequest/resolved to an event and forgets the pending reply", async () => {
    const { transport, backend, events } = await openBackend();
    transport.server({ method: "item/commandExecution/requestApproval", id: 6, params: approvalParams() });
    events.length = 0;

    transport.server({ method: "serverRequest/resolved", params: { threadId: THREAD_ID, requestId: 6 } });

    assert.deepEqual(events, [{ type: "server-request-resolved", threadId: THREAD_ID, requestId: 6 }]);
    const before = transport.frames().length;
    backend.answerServerRequest(6, { decision: "accept" });
    await flush();
    assert.equal(transport.frames().length, before, "a resolved request never gets a late duplicate reply");
  });

  it("declines legacy v1 approvals immediately and logs them instead of opening a callback", async () => {
    const { transport, backend, events } = await openBackend();

    transport.server({
      method: "execCommandApproval",
      id: 7,
      params: { conversationId: THREAD_ID, callId: "call-1", approvalId: null, command: ["ls"], cwd: CWD, reason: null, parsedCmd: [] },
    });
    transport.server({
      method: "applyPatchApproval",
      id: 8,
      params: { conversationId: THREAD_ID, callId: "call-2", fileChanges: {}, reason: null, grantRoot: null },
    });

    assert.deepEqual(events, []);
    assert.deepEqual(transport.lastFrame(), {
      id: 8,
      result: { decision: { denied: { rejection: "client declined (legacy v1 request)" } } },
    });
    const logged = transport.logLines.join("\n");
    assert.match(logged, /execCommandApproval/);
    assert.match(logged, /applyPatchApproval/);
    void backend;
  });

  it("declines a malformed approval safely instead of hanging on a callback", async () => {
    const { transport, backend, events } = await openBackend();

    transport.server({ method: "item/commandExecution/requestApproval", id: 9, params: { command: "ls" } });

    assert.deepEqual(events, []);
    assert.deepEqual(transport.lastFrame(), { id: 9, result: { decision: "decline" } });
    assert.match(transport.logLines.join("\n"), /invalid approval params/);
    void backend;
  });

  it("routes non-approval requests through the #21 seam and declines them safely for now", async () => {
    const { transport } = await openBackend();

    transport.server({ method: "item/tool/requestUserInput", id: 10, params: { threadId: THREAD_ID, turnId: "turn-1", itemId: "i", questions: [] } });

    assert.deepEqual(transport.lastFrame(), { id: 10, result: { answers: {} } });
    assert.match(transport.logLines.join("\n"), /requestUserInput/);
  });

  it("records log lines through the public log seam", async () => {
    const { transport, backend } = await openBackend();
    backend.log("approval for another thread declined");
    assert.match(transport.logLines.at(-1) ?? "", /another thread/);
  });
});