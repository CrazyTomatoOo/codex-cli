import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SessionStore, isTerminalTurn, itemDisplayStatus } from "../src/backend/session-store.js";

const THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";

function turnPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "turn-1",
    status: "inProgress",
    items: [],
    error: null,
    startedAt: 100,
    completedAt: null,
    ...overrides,
  };
}

describe("SessionStore live projection", () => {
  it("projects turn/started plus agent deltas into one ordered turn with one merged item", () => {
    const store = new SessionStore();

    store.applyNotification("turn/started", { threadId: THREAD, turn: turnPayload() });
    store.applyNotification("item/started", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "agentMessage", id: "a1", text: "" },
    });
    store.applyNotification("item/agentMessage/delta", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "a1",
      delta: "Hello",
    });
    store.applyNotification("item/agentMessage/delta", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "a1",
      delta: " world",
    });
    store.applyNotification("item/completed", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "agentMessage", id: "a1", text: "Hello world", completedAtMs: 9_000 },
    });

    assert.equal(store.turns.length, 1);
    assert.equal(store.turns[0]?.id, "turn-1");
    assert.deepEqual(store.turns[0]?.items.map((item) => item.id), ["a1"]);

    const found = store.getItem("a1");
    assert.equal(found?.turnId, "turn-1");
    assert.equal(found?.item.kind, "agentMessage");
    assert.equal(found?.item.kind === "agentMessage" ? found.item.text : "", "Hello world");
    assert.equal(store.mode, "writable");
  });
});
describe("SessionStore structured item projection", () => {
  it("projects reasoning, command, patch, MCP, search, plan and error notifications", () => {
    const store = new SessionStore({ threadId: THREAD, historyMode: "paginated" });
    store.applyNotification("turn/started", { threadId: THREAD, turn: turnPayload() });

    store.applyNotification("item/started", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "reasoning", id: "r1", summary: [], content: [] },
    });
    store.applyNotification("item/reasoning/summaryPartAdded", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "r1",
      summaryIndex: 1,
    });
    store.applyNotification("item/reasoning/summaryTextDelta", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "r1",
      summaryIndex: 1,
      delta: "looked at it",
    });
    store.applyNotification("item/reasoning/textDelta", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "r1",
      contentIndex: 0,
      delta: "raw thought",
    });

    store.applyNotification("item/started", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/tmp", status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null },
    });
    store.applyNotification("item/commandExecution/outputDelta", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "c1",
      delta: "a.txt\n",
    });
    store.applyNotification("item/completed", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/tmp", status: "completed", aggregatedOutput: "a.txt\nb.txt\n", exitCode: 0, durationMs: 12 },
    });

    store.applyNotification("item/started", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "fileChange", id: "f1", changes: [], status: "inProgress" },
    });
    store.applyNotification("item/completed", {
      threadId: THREAD,
      turnId: "turn-1",
      item: {
        type: "fileChange",
        id: "f1",
        changes: [{ path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "+1\n-1" }],
        status: "completed",
      },
    });
    store.applyNotification("item/fileChange/patchUpdated", {
      threadId: THREAD,
      turnId: "turn-1",
      itemId: "f1",
      changes: [
        { path: "src/a.ts", kind: { type: "add", move_path: null }, diff: "hello" },
        { path: "src/b.ts", kind: { type: "delete", move_path: null }, diff: "bye" },
      ],
    });

    store.applyNotification("item/completed", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "mcpToolCall", id: "m1", server: "fs", tool: "read", status: "completed", arguments: { path: "x" }, result: null, error: null, durationMs: 3 },
    });
    store.applyNotification("item/completed", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "webSearch", id: "w1", query: "pi-tui", action: { type: "search" }, results: [{}, {}] },
    });
    store.applyNotification("item/started", {
      threadId: THREAD,
      turnId: "turn-1",
      item: { type: "plan", id: "p1", text: "" },
    });
    store.applyNotification("item/plan/delta", { threadId: THREAD, turnId: "turn-1", itemId: "p1", delta: "plan text" });
    store.applyNotification("turn/plan/updated", {
      threadId: THREAD,
      turnId: "turn-1",
      explanation: null,
      plan: [{ step: "one", status: "completed" }],
    });
    store.applyNotification("error", {
      threadId: THREAD,
      turnId: "turn-1",
      willRetry: false,
      error: { message: "boom", codexErrorInfo: null, additionalDetails: null },
    });

    const turn = store.getTurn("turn-1");
    assert.deepEqual(turn?.items.map((item) => item.id), ["r1", "c1", "f1", "m1", "w1", "p1"]);

    const reasoning = store.getItem("r1")?.item;
    assert.ok(reasoning?.kind === "reasoning");
    assert.deepEqual(reasoning.summary, ["", "looked at it"]);
    assert.deepEqual(reasoning.content, ["raw thought"]);

    const command = store.getItem("c1")?.item;
    assert.ok(command?.kind === "commandExecution");
    assert.equal(command.status, "completed");
    assert.equal(command.aggregatedOutput, "a.txt\nb.txt\n");
    assert.equal(command.exitCode, 0);

    const fileChange = store.getItem("f1")?.item;
    assert.ok(fileChange?.kind === "fileChange");
    assert.deepEqual(fileChange.changes.map((change) => [change.path, change.kind]), [
      ["src/a.ts", "add"],
      ["src/b.ts", "delete"],
    ]);

    const mcp = store.getItem("m1")?.item;
    assert.ok(mcp?.kind === "mcpToolCall");
    assert.equal(mcp.server, "fs");

    const search = store.getItem("w1")?.item;
    assert.ok(search?.kind === "webSearch");
    assert.equal(search.results?.length, 2);

    const planItem = store.getItem("p1")?.item;
    assert.ok(planItem?.kind === "plan");
    assert.equal(planItem.text, "plan text");

    assert.deepEqual(turn?.plan, [{ step: "one", status: "completed" }]);
    assert.equal(turn?.error?.message, "boom");
    assert.equal(store.notices.length, 1);
  });
});

function historyTurn(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status: "completed",
    items: [],
    error: null,
    itemsView: "full",
    startedAt: 1,
    completedAt: 2,
    ...overrides,
  };
}

function userItem(id: string, text: string): Record<string, unknown> {
  return { type: "userMessage", id, clientId: null, content: [{ type: "text", text, text_elements: [] }] };
}

describe("SessionStore history pages", () => {
  it("keeps ascending page order, merges turns by id and passes cursors through verbatim", () => {
    const store = new SessionStore({ threadId: THREAD, historyMode: "paginated" });
    const opaqueCursor = "eyJ0dXJuIjoiYTFhMiJ9==";

    store.replaceHistory(
      [historyTurn("turn-10", { items: [userItem("u10", "ten")] }), historyTurn("turn-11")],
      opaqueCursor,
    );
    assert.deepEqual(store.turns.map((turn) => turn.id), ["turn-10", "turn-11"]);
    assert.equal(store.nextCursor, opaqueCursor);
    assert.equal(store.getItem("u10")?.turnId, "turn-10");
    assert.equal(store.paginated, true);

    store.prependHistory([historyTurn("turn-9")], "next-page");
    assert.deepEqual(store.turns.map((turn) => turn.id), ["turn-9", "turn-10", "turn-11"]);
    assert.equal(store.nextCursor, "next-page");

    // An overlapping page must not duplicate the turn; new items merge into the existing one.
    store.prependHistory(
      [historyTurn("turn-9", { items: [userItem("u9", "nine")] }), historyTurn("turn-10")],
      null,
    );
    assert.deepEqual(store.turns.map((turn) => turn.id), ["turn-9", "turn-10", "turn-11"]);
    assert.deepEqual(store.turns[0]?.items.map((item) => item.id), ["u9"]);
    assert.equal(store.nextCursor, null);
  });
});

describe("SessionStore settled status", () => {
  it("marks unfinished items of an interrupted turn as interrupted, never as success", () => {
    const store = new SessionStore({ threadId: THREAD });
    store.replaceHistory([
      {
        id: "turn-int",
        status: "interrupted",
        error: { message: "interrupted by user" },
        itemsView: "full",
        items: [
          { type: "commandExecution", id: "cmd-running", command: "sleep", status: "inProgress", completedAtMs: null },
          { type: "agentMessage", id: "msg-done", text: "partial", completedAtMs: 5_000 },
          { type: "reasoning", id: "think-open", summary: ["x"], content: [], completedAtMs: null },
          { type: "commandExecution", id: "cmd-done", command: "ls", status: "completed", completedAtMs: 4_000 },
        ],
      },
      {
        id: "turn-failed",
        status: "failed",
        itemsView: "full",
        items: [{ type: "commandExecution", id: "cmd-failed", command: "x", status: "inProgress", completedAtMs: null }],
      },
      {
        id: "turn-done",
        status: "completed",
        itemsView: "full",
        items: [{ type: "commandExecution", id: "cmd-settled", command: "y", status: "inProgress", completedAtMs: null }],
      },
    ], null);

    const interrupted = store.getTurn("turn-int")!;
    assert.equal(itemDisplayStatus(interrupted, interrupted.items[0]!), "interrupted");
    assert.equal(itemDisplayStatus(interrupted, interrupted.items[1]!), "completed");
    assert.equal(itemDisplayStatus(interrupted, interrupted.items[2]!), "interrupted");
    assert.equal(itemDisplayStatus(interrupted, interrupted.items[3]!), "completed");

    const failed = store.getTurn("turn-failed")!;
    assert.equal(itemDisplayStatus(failed, failed.items[0]!), "failed");

    const done = store.getTurn("turn-done")!;
    assert.equal(itemDisplayStatus(done, done.items[0]!), "completed");
    assert.equal(isTerminalTurn(interrupted), true);
  });
});
