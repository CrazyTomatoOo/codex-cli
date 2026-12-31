import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexBackend, formatSandboxPolicy } from "../src/backend/codex-backend.js";
import { BackendRequestError, type BackendEvent, type ThreadStartInfo } from "../src/backend/backend.js";
import { FakeTransport } from "./helpers/fake-transport.js";

const CWD = "/tmp/codex-tui-work";

const initResult = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

/** Starts open() and answers the initialize request, then returns the live backend. */
async function openBackend(options: { transport?: FakeTransport; maxNonJsonLinesBeforeHandshake?: number } = {}): Promise<{
  transport: FakeTransport;
  backend: CodexBackend;
  events: BackendEvent[];
}> {
  const transport = options.transport ?? new FakeTransport();
  const opening = CodexBackend.open({
    transport,
    cwd: CWD,
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
    ...(options.maxNonJsonLinesBeforeHandshake === undefined
      ? {}
      : { maxNonJsonLinesBeforeHandshake: options.maxNonJsonLinesBeforeHandshake }),
  });
  transport.server({ id: 0, result: initResult });
  const backend = await opening;
  const events: BackendEvent[] = [];
  backend.onEvent((event) => events.push(event));
  return { transport, backend, events };
}

async function startedBackend(): Promise<{
  transport: FakeTransport;
  backend: CodexBackend;
  events: BackendEvent[];
  info: ThreadStartInfo;
}> {
  const opened = await openBackend();
  const starting = opened.backend.startThread();
  opened.transport.server(threadStartResponse());
  const info = await starting;
  return { ...opened, info };
}

function threadStartResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    result: {
    thread: {
      id: "01a2c761-9004-7892-bd68-22997978cdaa",
      preview: "",
      ephemeral: false,
      historyMode: "paginated",
      model: "gpt-6.3-astra",
      modelProvider: "openai",
      reasoningEffort: "medium",
      cwd: CWD,
      status: { type: "idle" },
      turns: [],
      someFutureThreadField: true,
    },
    model: "gpt-6.3-astra",
    modelProvider: "openai",
    serviceTier: null,
    cwd: CWD,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "readOnly", networkAccess: false },
    reasoningEffort: "medium",
    brandNewTopLevelField: { nested: 1 },
    ...overrides,
    },
  };
}

describe("CodexBackend handshake", () => {
  it("runs initialize -> initialized -> thread/start in that order", async () => {
    const { backend, transport } = await startedBackend();

    const methods = transport.frames().map((frame) => frame.method ?? `response:${String(frame.id)}`);
    assert.deepEqual(methods, ["initialize", "initialized", "thread/start"]);
    assert.equal(backend.logPath, "/tmp/fake-codex/app-server-fake.log");
  });
});

describe("CodexBackend thread/start", () => {
  it("sends exactly cwd, update_plan config, paginated history and ephemeral:false", async () => {
    const { transport } = await startedBackend();

    const frame = transport.frames()[2];
    assert.deepEqual(frame, {
      id: 1,
      method: "thread/start",
      params: {
        cwd: CWD,
        config: { "tools.update_plan.enabled": true },
        historyMode: "paginated",
        ephemeral: false,
      },
    });

    const params = frame?.params as Record<string, unknown>;
    for (const forbidden of ["model", "modelProvider", "approvalPolicy", "sandbox"]) {
      assert.equal(forbidden in params, false, `request must omit ${forbidden} so the user's config applies`);
    }
    assert.equal("jsonrpc" in (frame ?? {}), false);
  });

  it("backfills the effective model, effort, approval and sandbox from the response", async () => {
    const { info } = await startedBackend();

    assert.deepEqual(info, {
      threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
      cwd: CWD,
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      historyMode: "paginated",
      // thread.status.type from the reply (reconnect reconciliation reads it, C1).
      threadStatus: "idle",
      modelProvider: "openai",
    });
  });

  it("parses the response as a superset: extra thread fields, top-level fields and object sandbox", async () => {
    const opened = await openBackend();
    const starting = opened.backend.startThread();
    opened.transport.server(
      threadStartResponse({
        thread: { id: "th-lenient", historyMode: "paginated", extra: null },
        model: null,
        reasoningEffort: null,
        approvalPolicy: { granular: { sandbox_approval: true, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: false } },
        sandbox: { type: "workspaceWrite", writableRoots: ["/tmp"], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: true },
      }),
    );

    const info = await starting;
    assert.equal(info.threadId, "th-lenient");
    assert.equal(info.model, null);
    assert.equal(info.reasoningEffort, null);
    assert.equal(info.approvalPolicy, "granular");
    assert.equal(info.sandbox, "workspace-write+net");
  });

  it("rejects with the server error when thread/start fails", async () => {
    const opened = await openBackend();
    const starting = opened.backend.startThread();
    opened.transport.server({ id: 1, error: { code: -32600, message: "thread/start.historyMode requires experimentalApi capability" } });

    await assert.rejects(starting, /requires experimentalApi capability/);
  });

  it("rejects a thread/start response without a thread id instead of crashing later", async () => {
    const opened = await openBackend();
    const starting = opened.backend.startThread();
    opened.transport.server({ id: 1, result: { model: "m" } });

    await assert.rejects(starting, /thread\/start response has no thread\.id/);
  });
});

describe("CodexBackend turn lifecycle", () => {
  it("starts a turn with one text input carrying text_elements: []", async () => {
    const { backend, transport, info } = await startedBackend();

    const starting = backend.startTurn({ text: "say hi" });
    assert.deepEqual(transport.lastFrame(), {
      id: 2,
      method: "turn/start",
      params: { threadId: info.threadId, input: [{ type: "text", text: "say hi", text_elements: [] }] },
    });

    transport.server({ id: 2, result: { turn: { id: "turn-1", status: "inProgress", items: [] } } });
    assert.deepEqual(await starting, { turnId: "turn-1" });
  });

  it("refuses to start a turn before a thread exists", async () => {
    const { backend } = await openBackend();
    await assert.rejects(backend.startTurn({ text: "hi" }), /no thread/i);
  });

  it("steers with the exact TurnSteerParams shape", async () => {
    const { backend, transport, info } = await startedBackend();
    const clientUserMessageId = "9b4a0f0a-3f6e-4f0a-9a65-0f7a5c2e21d4";

    const steering = backend.steerTurn({
      expectedTurnId: "turn-7",
      clientUserMessageId,
      input: [
        { type: "text", text: "focus", text_elements: [] },
        { type: "localImage", path: "/tmp/shot.png" },
      ],
    });

    assert.deepEqual(transport.lastFrame(), {
      id: 2,
      method: "turn/steer",
      params: {
        threadId: info.threadId,
        expectedTurnId: "turn-7",
        clientUserMessageId,
        input: [
          { type: "text", text: "focus", text_elements: [] },
          { type: "localImage", path: "/tmp/shot.png" },
        ],
      },
    });

    transport.server({ id: 2, result: { turnId: "turn-7" } });
    assert.deepEqual(await steering, { turnId: "turn-7" });
  });

  it("maps a steer -32600 reply to a BackendRequestError with its code and data", async () => {
    const { backend, transport } = await startedBackend();

    const failing = backend.steerTurn({
      expectedTurnId: "turn-7",
      clientUserMessageId: "9b4a0f0a-3f6e-4f0a-9a65-0f7a5c2e21d4",
      input: [{ type: "text", text: "focus", text_elements: [] }],
    });
    transport.server({
      id: 2,
      error: { code: -32600, message: "no active turn to steer", data: { reason: "noActiveTurn" } },
    });

    await assert.rejects(
      failing,
      (error: unknown) =>
        error instanceof BackendRequestError &&
        error.code === -32600 &&
        error.message === "no active turn to steer" &&
        (error.data as { reason?: string }).reason === "noActiveTurn",
    );
  });

  it("interrupts by thread and turn id and tolerates 'no active turn'", async () => {
    const { backend, transport, info } = await startedBackend();

    const interrupting = backend.interruptTurn("turn-9");
    assert.deepEqual(transport.lastFrame(), {
      id: 2,
      method: "turn/interrupt",
      params: { threadId: info.threadId, turnId: "turn-9" },
    });
    transport.server({ id: 2, result: {} });
    await interrupting;

    const second = backend.interruptTurn("turn-9");
    assert.equal(transport.lastFrame()?.method, "turn/interrupt");
    transport.server({ id: 3, error: { code: -32600, message: "no active turn to interrupt" } });
    await second;
  });

  it("maps the stream notifications to backend events", async () => {
    const { backend, transport, events, info } = await startedBackend();

    transport.server({ method: "thread/status/changed", params: { threadId: info.threadId, status: { type: "active", activeFlags: [] } } });
    transport.server({
      method: "turn/started",
      params: { threadId: info.threadId, turn: { id: "turn-1", status: "inProgress", items: [], error: null, startedAt: 1 } },
    });
    transport.server({
      method: "item/started",
      params: {
        threadId: info.threadId,
        turnId: "turn-1",
        item: {
          type: "userMessage",
          id: "user-1",
          content: [
            { type: "text", text: "say ", text_elements: [] },
            { type: "text", text: "hi", text_elements: [] },
          ],
        },
      },
    });
    transport.server({
      method: "item/started",
      params: { threadId: info.threadId, turnId: "turn-1", item: { type: "agentMessage", id: "agent-1", text: "" } },
    });
    transport.server({
      method: "item/agentMessage/delta",
      params: { threadId: info.threadId, turnId: "turn-1", itemId: "agent-1", delta: "Hel" },
    });
    transport.server({
      method: "item/agentMessage/delta",
      params: { threadId: info.threadId, turnId: "turn-1", itemId: "agent-1", delta: "lo" },
    });
    transport.server({
      method: "item/completed",
      params: {
        threadId: info.threadId,
        turnId: "turn-1",
        item: { type: "agentMessage", id: "agent-1", text: "Hello" },
      },
    });
    transport.server({
      method: "turn/completed",
      params: { threadId: info.threadId, turn: { id: "turn-1", status: "completed", items: [], error: null } },
    });

    assert.deepEqual(
      events.map((event) => event.type),
      [
        "thread-status",
        "turn-started",
        "item-started",
        "item-started",
        "agent-message-delta",
        "agent-message-delta",
        "item-completed",
        "turn-completed",
      ],
    );
    const userItem = events[2];
    assert.deepEqual(userItem?.type === "item-started" ? userItem.item : undefined, {
      kind: "user-message",
      id: "user-1",
      text: "say hi",
    });
    assert.deepEqual(events[4]?.type === "agent-message-delta" ? events[4].delta : undefined, "Hel");
    assert.deepEqual(
      events[7]?.type === "turn-completed"
        ? { status: events[7].status, turnId: events[7].turnId }
        : undefined,
      { status: "completed", turnId: "turn-1" },
    );
    assert.equal(backend.logPath?.endsWith("app-server-fake.log"), true);
  });

  it("maps failed turns with their error message and interrupted turns without one", async () => {
    const { transport, events } = await startedBackend();

    transport.server({
      method: "turn/completed",
      params: {
        threadId: "th",
        turn: { id: "turn-a", status: "failed", items: [], error: { message: "boom", codexErrorInfo: null, additionalDetails: null, misalignment: null } },
      },
    });
    transport.server({
      method: "turn/completed",
      params: { threadId: "th", turn: { id: "turn-b", status: "interrupted", items: [], error: null } },
    });

    assert.deepEqual(events, [
      { type: "turn-completed", threadId: "th", turnId: "turn-a", status: "failed", errorMessage: "boom" },
      { type: "turn-completed", threadId: "th", turnId: "turn-b", status: "interrupted" },
    ]);
  });

  it("maps warning and error notifications, keeping willRetry", async () => {
    const { transport, events, info } = await startedBackend();

    transport.server({ method: "warning", params: { threadId: null, message: "falling back to HTTPS" } });
    transport.server({
      method: "error",
      params: {
        error: { message: "Reconnecting... 2/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: null, misalignment: null },
        willRetry: true,
        threadId: info.threadId,
        turnId: "turn-1",
      },
    });

    assert.deepEqual(events, [
      { type: "warning", message: "falling back to HTTPS" },
      { type: "error", message: "Reconnecting... 2/5", willRetry: true },
    ]);
  });

  it("maps userMessage clientId, thread/compacted and failed-turn diagnostics", async () => {
    const { transport, events, info } = await startedBackend();

    transport.server({
      method: "item/started",
      params: {
        threadId: info.threadId,
        turnId: "turn-1",
        item: {
          type: "userMessage",
          id: "user-1",
          clientId: "9b4a0f0a-3f6e-4f0a-9a65-0f7a5c2e21d4",
          content: [{ type: "text", text: "focus", text_elements: [] }],
        },
      },
    });
    transport.server({ method: "thread/compacted", params: { threadId: info.threadId, turnId: "turn-1" } });
    transport.server({
      method: "turn/completed",
      params: {
        threadId: info.threadId,
        turn: {
          id: "turn-1",
          status: "failed",
          items: [],
          error: {
            message: "401 Unauthorized",
            codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
            additionalDetails: "request id: req_123",
            misalignment: null,
          },
        },
      },
    });

    assert.deepEqual(events, [
      {
        type: "item-started",
        threadId: info.threadId,
        turnId: "turn-1",
        item: { kind: "user-message", id: "user-1", text: "focus", clientId: "9b4a0f0a-3f6e-4f0a-9a65-0f7a5c2e21d4" },
      },
      { type: "thread-compacted", threadId: info.threadId, turnId: "turn-1" },
      {
        type: "turn-completed",
        threadId: info.threadId,
        turnId: "turn-1",
        status: "failed",
        errorMessage: "401 Unauthorized",
        errorDetails: {
          codexErrorInfo: '{"httpConnectionFailed":{"httpStatusCode":401}}',
          additionalDetails: "request id: req_123",
        },
      },
    ]);
  });

  it("ignores notifications this slice does not render, without crashing", async () => {
    const { transport, events, info } = await startedBackend();

    for (const [method, params] of [
      ["thread/tokenUsage/updated", { threadId: info.threadId, turnId: "turn-1", tokenUsage: { total: {}, last: {}, modelContextWindow: 1 } }],
      ["deprecationNotice", { summary: "x", details: null }],
      ["someFutureNotification", { anything: true }],
    ] as const) {
      transport.server({ method, params, emittedAtMs: 1 });
    }

    // `serverRequest/resolved` is handled by the approvals slice; it carries a request id,
    // so it is asserted separately in `backend-approvals.test.ts`.
    assert.deepEqual(events, []);
  });

  it("maps reasoning, command-output, patch-updated and plan notifications", async () => {
    const { transport, events, info } = await startedBackend();
    const base = { threadId: info.threadId, turnId: "turn-1" };

    transport.server({ method: "item/reasoning/summaryPartAdded", params: { ...base, itemId: "r1", summaryIndex: 1 } });
    transport.server({ method: "item/reasoning/summaryTextDelta", params: { ...base, itemId: "r1", summaryIndex: 1, delta: "thinking" } });
    transport.server({ method: "item/reasoning/textDelta", params: { ...base, itemId: "r1", contentIndex: 0, delta: "raw" } });
    transport.server({ method: "item/commandExecution/outputDelta", params: { ...base, itemId: "c1", delta: "stdout" } });
    transport.server({
      method: "item/fileChange/patchUpdated",
      params: { ...base, itemId: "f1", changes: [{ path: "a.ts", kind: "update", diff: "@@" }] },
    });
    transport.server({
      method: "turn/plan/updated",
      params: { ...base, explanation: "why", plan: [{ step: "x", status: "inProgress" }] },
    });

    assert.deepEqual(events, [
      { type: "reasoning-summary-part-added", ...base, itemId: "r1", summaryIndex: 1 },
      { type: "reasoning-summary-delta", ...base, itemId: "r1", summaryIndex: 1, delta: "thinking" },
      { type: "reasoning-text-delta", ...base, itemId: "r1", contentIndex: 0, delta: "raw" },
      { type: "command-output-delta", ...base, itemId: "c1", delta: "stdout" },
      { type: "file-change-patch-updated", ...base, itemId: "f1", changes: [{ path: "a.ts", kind: "update", diff: "@@" }] },
      { type: "plan-updated", ...base, explanation: "why", plan: [{ step: "x", status: "inProgress" }] },
    ]);
  });
});

describe("CodexBackend noise tolerance", () => {
  it("logs non-JSON stdout lines with a running count and keeps working", async () => {
    const { backend, transport, events } = await startedBackend();

    transport.raw("this is not json\n");
    transport.raw("{broken\n");

    assert.equal(transport.logLines.length, 2);
    assert.match(transport.logLines[0] ?? "", /non-JSON.*1/i);
    assert.match(transport.logLines[0] ?? "", /this is not json/);
    assert.match(transport.logLines[1] ?? "", /non-JSON.*2/i);

    transport.server({ method: "warning", params: { threadId: null, message: "still alive" } });
    assert.deepEqual(events, [{ type: "warning", message: "still alive" }]);
    assert.equal(backend.logPath !== undefined, true);
  });

  it("fails startup once more than 20 non-JSON lines arrive before the handshake completes", async () => {
    const transport = new FakeTransport();
    const opening = CodexBackend.open({
      transport,
      cwd: CWD,
      clientInfo: { name: "codex_pitui", version: "0.0.1" },
    });

    for (let index = 0; index < 21; index++) transport.raw(`noise ${index}\n`);

    await assert.rejects(opening, /non-JSON/i);
    assert.equal(transport.stopCalls, 1, "the wedged child is stopped");
  });
});

describe("CodexBackend shutdown", () => {
  it("reports an unexpected child exit once and rejects later requests", async () => {
    const { backend, transport, events } = await startedBackend();

    transport.emitExit({ code: 1, signal: null, expected: false });

    assert.deepEqual(events.at(-1), { type: "backend-exited", expected: false, code: 1, signal: null });
    await assert.rejects(backend.startTurn({ text: "hi" }), /exit|closed/i);
  });

  it("shutdown is idempotent and refuses new turns", async () => {
    const { backend, transport } = await startedBackend();

    await backend.shutdown();
    await backend.shutdown();

    assert.equal(transport.stopCalls, 1);
    await assert.rejects(backend.startTurn({ text: "hi" }), /shut|closed/i);
  });

  it("sends an expected exit notice with expected:true", async () => {
    const { backend, transport, events } = await startedBackend();

    transport.server({ method: "turn/started", params: { threadId: "th", turn: { id: "turn-1" } } });
    const shutting = backend.shutdown();
    transport.emitExit({ code: 0, signal: null, expected: true });
    await shutting;

    assert.deepEqual(
      events.filter((event) => event.type === "backend-exited"),
      [{ type: "backend-exited", expected: true, code: 0, signal: null }],
    );
  });

  it("passes through methods without a dedicated wrapper", async () => {
    const { backend, transport } = await startedBackend();

    const listing = backend.request("thread/list", { limit: 5, useStateDbOnly: true });
    assert.deepEqual(transport.lastFrame(), {
      id: 2,
      method: "thread/list",
      params: { limit: 5, useStateDbOnly: true },
    });
    transport.server({ id: 2, result: { data: [], nextCursor: null, backwardsCursor: null } });
    assert.deepEqual(await listing, { data: [], nextCursor: null, backwardsCursor: null });
  });
});

describe("formatSandboxPolicy", () => {
  it("formats every sandbox variant compactly", () => {
    assert.equal(formatSandboxPolicy({ type: "dangerFullAccess" }), "danger-full-access");
    assert.equal(formatSandboxPolicy({ type: "readOnly", networkAccess: false }), "read-only");
    assert.equal(formatSandboxPolicy({ type: "readOnly", networkAccess: true }), "read-only+net");
    assert.equal(
      formatSandboxPolicy({ type: "workspaceWrite", writableRoots: ["/tmp"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }),
      "workspace-write",
    );
    assert.equal(formatSandboxPolicy({ type: "externalSandbox", networkAccess: "enabled" }), "external");
    assert.equal(formatSandboxPolicy("read-only"), "read-only");
    assert.equal(formatSandboxPolicy(null), null);
  });
});
