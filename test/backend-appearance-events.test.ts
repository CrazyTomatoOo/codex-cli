import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexBackend, mapItem } from "../src/backend/codex-backend.js";
import type { BackendEvent, StreamItem } from "../src/backend/backend.js";
import { FakeTransport } from "./helpers/fake-transport.js";

const CWD = "/tmp/codex-tui-work";

const initResult = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

async function startedBackend(): Promise<{
  transport: FakeTransport;
  backend: CodexBackend;
  events: BackendEvent[];
  threadId: string;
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

  const starting = backend.startThread();
  transport.server({
    id: 1,
    result: {
      thread: { id: "thread-1", historyMode: "paginated", status: { type: "idle" } },
      model: "gpt-6.3-astra",
      cwd: CWD,
      approvalPolicy: "on-request",
      sandbox: { type: "readOnly", networkAccess: false },
      reasoningEffort: "medium",
    },
  });
  await starting;
  return { transport, backend, events, threadId: "thread-1" };
}

describe("mapItem typed projections", () => {
  it("keeps localImage paths from user message content", () => {
    const item = mapItem({
      type: "userMessage",
      id: "u1",
      clientId: null,
      content: [
        { type: "text", text: "look", text_elements: [] },
        { type: "localImage", path: "/tmp/pasted.png" },
      ],
    });

    assert.equal(item?.kind, "user-message");
    if (item?.kind !== "user-message") return;
    assert.equal(item.text, "look");
    assert.deepEqual(item.images, ["/tmp/pasted.png"]);
  });

  it("projects commandExecution output, status and timing", () => {
    const item = mapItem({
      type: "commandExecution",
      id: "cmd-1",
      command: "npm test",
      cwd: CWD,
      status: "failed",
      aggregatedOutput: "boom\n",
      exitCode: 1,
      durationMs: 3200,
    });

    assert.equal(item?.kind, "command");
    if (item?.kind !== "command") return;
    assert.equal(item.command, "npm test");
    assert.equal(item.status, "failed");
    assert.equal(item.aggregatedOutput, "boom\n");
    assert.equal(item.exitCode, 1);
    assert.equal(item.durationMs, 3200);
    assert.equal(item.raw?.["type"], "commandExecution");
  });

  it("projects reasoning summaries and raw content", () => {
    const item = mapItem({ type: "reasoning", id: "r1", summary: ["one", "two"], content: ["raw"] });

    assert.equal(item?.kind, "reasoning");
    if (item?.kind !== "reasoning") return;
    assert.deepEqual(item.summary, ["one", "two"]);
    assert.deepEqual(item.content, ["raw"]);
    assert.equal(item.raw?.["type"], "reasoning");
  });

  it("projects MCP arguments, text result, inline images and error", () => {
    const item = mapItem({
      type: "mcpToolCall",
      id: "m1",
      server: "filesystem",
      tool: "read_file",
      status: "completed",
      arguments: { path: "a.ts" },
      result: {
        content: [
          { type: "text", text: "file contents" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
      error: null,
      durationMs: 400,
    });

    assert.equal(item?.kind, "mcp");
    if (item?.kind !== "mcp") return;
    assert.equal(item.server, "filesystem");
    assert.equal(item.resultText, "file contents");
    assert.deepEqual(item.images, [{ data: "aGVsbG8=", mimeType: "image/png" }]);
    assert.equal(item.durationMs, 400);
    assert.deepEqual(item.arguments, { path: "a.ts" });
  });

  it("projects web search queries/results and plain plan text", () => {
    const web = mapItem({
      type: "webSearch",
      id: "w1",
      query: "pi-tui",
      action: { type: "search" },
      results: [{ title: "one", url: "https://x.test" }],
    });
    assert.equal(web?.kind, "web-search");
    if (web?.kind === "web-search") assert.equal(web.query, "pi-tui");

    const plan = mapItem({ type: "plan", id: "p1", text: "1. do it" });
    assert.deepEqual(plan, { kind: "plan-text", id: "p1", text: "1. do it", raw: { type: "plan", id: "p1", text: "1. do it" } });
  });

  it("projects file changes with their change list and keeps the raw payload", () => {
    const item = mapItem({
      type: "fileChange",
      id: "f1",
      status: "completed",
      changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: "+x" }],
    });
    assert.equal(item?.kind, "file-change");
    if (item?.kind === "file-change") {
      assert.deepEqual(item.changes, [{ path: "a.ts", kind: "update", movePath: null, diff: "+x" }]);
      assert.equal(item.status, "completed");
      assert.equal(item.raw["type"], "fileChange");
    }

    const unknown = mapItem({ type: "sleep", id: "s1" });
    assert.equal(unknown?.kind, "other");
    if (unknown?.kind === "other") assert.equal(unknown.itemType, "sleep");
  });
});

describe("notification projection for live cards", () => {
  it("maps reasoning summary/part and raw deltas", async () => {
    const { transport, events, threadId } = await startedBackend();

    transport.server({
      method: "item/reasoning/summaryPartAdded",
      params: { threadId, turnId: "turn-1", itemId: "r1", summaryIndex: 1 },
    });
    transport.server({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId, turnId: "turn-1", itemId: "r1", summaryIndex: 1, delta: "thinking" },
    });
    transport.server({
      method: "item/reasoning/textDelta",
      params: { threadId, turnId: "turn-1", itemId: "r1", contentIndex: 0, delta: "raw" },
    });

    assert.deepEqual(events, [
      { type: "reasoning-summary-part-added", threadId, turnId: "turn-1", itemId: "r1", summaryIndex: 1 },
      { type: "reasoning-summary-delta", threadId, turnId: "turn-1", itemId: "r1", summaryIndex: 1, delta: "thinking" },
      { type: "reasoning-text-delta", threadId, turnId: "turn-1", itemId: "r1", contentIndex: 0, delta: "raw" },
    ]);
  });

  it("maps command output deltas", async () => {
    const { transport, events, threadId } = await startedBackend();
    transport.server({
      method: "item/commandExecution/outputDelta",
      params: { threadId, turnId: "turn-1", itemId: "c1", delta: "out\n" },
    });

    assert.deepEqual(events, [
      { type: "command-output-delta", threadId, turnId: "turn-1", itemId: "c1", delta: "out\n" },
    ]);
  });

  it("maps turn plan updates, token usage and compaction", async () => {
    const { transport, events, threadId } = await startedBackend();

    transport.server({
      method: "turn/plan/updated",
      params: {
        threadId,
        turnId: "turn-1",
        explanation: "why",
        plan: [
          { step: "done", status: "completed" },
          { step: "doing", status: "inProgress" },
        ],
      },
    });
    transport.server({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId: "turn-1",
        tokenUsage: { total: { totalTokens: 45200 }, last: { totalTokens: 1000 }, modelContextWindow: 272000 },
      },
    });
    transport.server({ method: "thread/compacted", params: { threadId, turnId: "turn-1" } });

    assert.deepEqual(events, [
      {
        type: "plan-updated",
        threadId,
        turnId: "turn-1",
        explanation: "why",
        plan: [
          { step: "done", status: "completed" },
          { step: "doing", status: "inProgress" },
        ],
      },
      { type: "token-usage", threadId, usedTokens: 45200, totalTokens: 272000 },
      { type: "thread-compacted", threadId, turnId: "turn-1" },
    ]);
  });

  it("still ignores unrelated notifications", async () => {
    const { transport, events, threadId } = await startedBackend();
    for (const [method, params] of [
      ["deprecationNotice", { summary: "x", details: null }],
      ["someFutureNotification", { anything: true }],
    ] as const) {
      transport.server({ method, params });
    }
    // `serverRequest/resolved` now maps to an event; the approvals tests cover it.
    assert.deepEqual(events, []);
  });
});

describe("StreamItem shape", () => {
  it("keeps user and agent items unchanged for the existing slice", () => {
    const item: StreamItem = { kind: "user-message", id: "u", text: "hi" };
    assert.deepEqual(item, { kind: "user-message", id: "u", text: "hi" });
  });
});
describe("fileChange patch updates", () => {
  it("maps patchUpdated and turn/diff/updated, and ignores the deprecated outputDelta", async () => {
    const { transport, events, threadId } = await startedBackend();

    transport.server({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId,
        turnId: "turn-1",
        itemId: "f1",
        changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b" }],
      },
    });
    transport.server({
      method: "turn/diff/updated",
      params: { threadId, turnId: "turn-1", diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b" },
    });
    transport.server({
      method: "item/fileChange/outputDelta",
      params: { threadId, turnId: "turn-1", itemId: "f1", delta: "+legacy" },
    });

    assert.deepEqual(events, [
      {
        type: "file-change-patch-updated",
        threadId,
        turnId: "turn-1",
        itemId: "f1",
        changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b" }],
      },
      {
        type: "turn-diff-updated",
        threadId,
        turnId: "turn-1",
        diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b",
      },
    ]);
  });
});
