import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BackendEvent } from "../src/backend/backend.js";
import { CodexBackend } from "../src/backend/codex-backend.js";
import { FakeTransport } from "./helpers/fake-transport.js";

/**
 * Ticket #21 backend seam (`interaction-approvals-steer.md` §2): `item/tool/requestUserInput`
 * and the two supported MCP elicitation modes surface as `user-request` events whose promise
 * resolves when the UI answers; unsupported modes and malformed payloads are declined with a
 * log line instead of a dangling callback.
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

function questionParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: THREAD_ID,
    turnId: "turn-1",
    itemId: "item-1",
    isBlocking: true,
    autoResolutionMs: null,
    questions: [
      {
        id: "q1",
        header: "Color",
        question: "Pick one",
        isOther: true,
        isSecret: false,
        options: [{ label: "Red", description: "" }],
      },
    ],
    ...overrides,
  };
}

describe("CodexBackend user-request dispatch", () => {
  it("surfaces requestUserInput as a user-request event and writes the nested answers on reply", async () => {
    const { transport, backend, events } = await openBackend();
    const params = questionParams();

    transport.server({ method: "item/tool/requestUserInput", id: 11, params });

    assert.deepEqual(events, [
      {
        type: "user-request",
        kind: "question",
        method: "item/tool/requestUserInput",
        requestId: 11,
        threadId: THREAD_ID,
        turnId: "turn-1",
        itemId: "item-1",
        params,
      },
    ]);
    assert.equal(transport.frames().filter((frame) => frame.id === 11 && "result" in frame).length, 0);

    backend.answerServerRequest(11, { answers: { q1: { answers: ["Red"] } } });
    await flush();

    assert.deepEqual(transport.lastFrame(), {
      id: 11,
      result: { answers: { q1: { answers: ["Red"] } } },
    });
  });

  it("surfaces a form elicitation and answers with the accept result verbatim", async () => {
    const { transport, backend, events } = await openBackend();
    const params = {
      threadId: THREAD_ID,
      turnId: "turn-1",
      serverName: "github",
      environmentId: null,
      mode: "form",
      _meta: null,
      message: "Fill in",
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    };

    transport.server({ method: "mcpServer/elicitation/request", id: 12, params });

    assert.deepEqual(events, [
      {
        type: "user-request",
        kind: "elicitation",
        method: "mcpServer/elicitation/request",
        requestId: 12,
        threadId: THREAD_ID,
        turnId: "turn-1",
        itemId: "",
        params,
      },
    ]);

    backend.answerServerRequest(12, { action: "accept", content: { name: "Ada" }, _meta: null });
    await flush();
    assert.deepEqual(transport.lastFrame(), {
      id: 12,
      result: { action: "accept", content: { name: "Ada" }, _meta: null },
    });
  });

  it("surfaces a url elicitation keyed by its request id", async () => {
    const { transport, events } = await openBackend();

    transport.server({
      method: "mcpServer/elicitation/request",
      id: 13,
      params: {
        threadId: THREAD_ID,
        turnId: null,
        serverName: "github",
        environmentId: null,
        mode: "url",
        _meta: null,
        message: "Authorize",
        url: "https://example.com/auth",
        elicitationId: "elicit-1",
      },
    });

    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event?.type, "user-request");
    assert.equal(event?.type === "user-request" ? event.kind : "", "elicitation");
    assert.equal(event?.type === "user-request" ? event.turnId : "x", "", "a standalone elicitation has no turn");
  });

  it("declines and logs unsupported elicitation modes without surfacing an event", async () => {
    const { transport, events } = await openBackend();

    transport.server({
      method: "mcpServer/elicitation/request",
      id: 14,
      params: { threadId: THREAD_ID, turnId: null, serverName: "srv", environmentId: null, mode: "openai/form", _meta: null, message: "x", requestedSchema: {} },
    });
    await flush();

    assert.deepEqual(events, []);
    assert.deepEqual(transport.lastFrame(), { id: 14, result: { action: "decline", content: null, _meta: null } });
    assert.match(transport.logLines.join("\n"), /openai\/form/);
  });

  it("declines a malformed question payload with the empty answers map", async () => {
    const { transport, events } = await openBackend();

    transport.server({ method: "item/tool/requestUserInput", id: 15, params: questionParams({ questions: [] }) });
    await flush();

    assert.deepEqual(events, []);
    assert.deepEqual(transport.lastFrame(), { id: 15, result: { answers: {} } });
    assert.match(transport.logLines.join("\n"), /requestUserInput/);
  });

  it("drops a deferred reply when serverRequest/resolved wins the race", async () => {
    const { transport, events } = await openBackend();

    transport.server({ method: "item/tool/requestUserInput", id: 16, params: questionParams() });
    assert.equal(events.length, 1);

    transport.server({ method: "serverRequest/resolved", params: { requestId: 16 } });
    await flush();

    assert.equal(transport.frames().filter((frame) => frame.id === 16 && "result" in frame).length, 0);
    assert.equal(events.at(-1)?.type, "server-request-resolved");
  });
});