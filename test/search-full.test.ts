import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SessionStore, type SessionTurn } from "../src/backend/session-store.js";
import { itemSearchText, searchSessionFull } from "../src/ui/search-full.js";

const THREAD = "thread-search-full";

/** Realistic store built from protocol-shaped notifications, not from rendered cards. */
function buildStore(): SessionStore {
  const store = new SessionStore({ threadId: THREAD, historyMode: "paginated" });
  store.applyNotification("turn/started", {
    threadId: THREAD,
    turn: { id: "turn-1", status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "userMessage",
      id: "u1",
      clientId: null,
      content: [{ type: "text", text: "帮我找 needle 出现在哪" }],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "commandExecution",
      id: "c1",
      command: "grep -rn TODO src/",
      status: "completed",
      aggregatedOutput: "line one\nENOENT: needle.txt missing\nline three\n",
      exitCode: 1,
      durationMs: 12,
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "fileChange",
      id: "f1",
      status: "completed",
      changes: [
        { path: "src/needle.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new needle line\n" },
      ],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "mcpToolCall",
      id: "m1",
      server: "filesystem",
      tool: "read_file",
      status: "completed",
      arguments: { path: "needle.md" },
      result: { content: [{ type: "text", text: "文件里也提到 needle" }] },
      error: null,
      durationMs: 5,
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: {
      type: "reasoning",
      id: "r1",
      summary: ["先定位 needle 的位置"],
      content: ["内部推理也提到 needle，但 raw 不导出"],
    },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-1",
    item: { type: "agentMessage", id: "a1", text: "结论：needle 在 src/ 下", phase: null },
  });

  store.applyNotification("turn/started", {
    threadId: THREAD,
    turn: { id: "turn-2", status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-2",
    item: { type: "webSearch", id: "w1", query: "needle 文档", action: null, results: [{ title: "needle docs" }] },
  });
  store.applyNotification("item/completed", {
    threadId: THREAD,
    turnId: "turn-2",
    item: { type: "plan", id: "p1", text: "- [ ] 替换 needle" },
  });
  store.applyNotification("turn/completed", {
    threadId: THREAD,
    turn: { id: "turn-1", status: "completed", items: [], error: null, startedAt: null, completedAt: null },
  });
  store.applyNotification("turn/completed", {
    threadId: THREAD,
    turn: { id: "turn-2", status: "completed", items: [], error: null, startedAt: null, completedAt: null },
  });
  return store;
}

describe("full-card search over the session data model", () => {
  it("finds matches in folded command output, diffs, MCP arguments/results and reasoning", () => {
    const result = searchSessionFull(buildStore().turns, "needle");
    const ids = result.hits.map((hit) => hit.itemId);
    assert.deepEqual(ids, ["u1", "c1", "f1", "m1", "r1", "a1", "w1", "p1"]);
    assert.equal(result.searchedTurns, 2);
    assert.equal(result.term, "needle");
    assert.ok(result.hits.every((hit) => hit.matchCount >= 1));
    assert.match(result.hits.find((hit) => hit.itemId === "c1")?.label ?? "", /grep -rn TODO/);
    assert.match(result.hits.find((hit) => hit.itemId === "f1")?.label ?? "", /src\/needle\.ts/);
    assert.match(result.hits.find((hit) => hit.itemId === "m1")?.label ?? "", /filesystem\/read_file/);
  });

  it("searches deep command output that a collapsed card would never render", () => {
    const store = new SessionStore({ threadId: THREAD });
    store.applyNotification("turn/started", {
      threadId: THREAD,
      turn: { id: "turn-deep", status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
    });
    const lines = Array.from({ length: 2000 }, (_, index) => `line ${String(index)}`);
    lines[3] = "the needle is buried here";
    for (const chunk of lines) store.applyNotification("item/commandExecution/outputDelta", {
      threadId: THREAD,
      turnId: "turn-deep",
      itemId: "cmd-deep",
      delta: `${chunk}\n`,
    });
    assert.equal(itemSearchText(store.turns[0]!.items[0]!).includes("needle"), true);
    const result = searchSessionFull(store.turns, "needle");
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0]?.itemId, "cmd-deep");
  });

  it("is case-insensitive, literal, and counts every occurrence in a card", () => {
    const store = buildStore();
    const lower = searchSessionFull(store.turns, "NEEDLE");
    assert.equal(lower.hits.length, 8);

    const literal = searchSessionFull(store.turns, "n..dle");
    assert.equal(literal.hits.length, 0, "regex metacharacters are literal");

    const assistant = searchSessionFull(store.turns, "needle").hits.find((hit) => hit.itemId === "a1");
    assert.equal(assistant?.matchCount, 1);
    const repeated = itemSearchText(store.turns[0]!.items[5]!);
    assert.match(repeated, /needle/);
  });

  it("returns nothing for an empty term and reports the searched turn count", () => {
    const result = searchSessionFull(buildStore().turns, "   ");
    assert.deepEqual(result.hits, []);
    assert.equal(result.searchedTurns, 2);
  });
});

describe("MCP image markers are one source (D4)", () => {
  it("indexes inline images with the same marker the card copies and export writes", () => {
    const item = {
      kind: "mcpToolCall" as const,
      id: "m-img",
      server: "shots",
      tool: "grab",
      status: "completed" as const,
      arguments: {},
      result: { content: [{ type: "image", data: "AAA", mimeType: "image/png" }] },
      error: null,
      durationMs: 1,
    } as unknown as Parameters<typeof itemSearchText>[0];

    assert.match(itemSearchText(item), /\[图片 image\/png\]/);
  });
});

describe("search over an explicit turn slice (new history page first)", () => {
  it("only reports hits from the turns it was given", () => {
    const store = buildStore();
    const page: readonly SessionTurn[] = store.turns.slice(1);
    const result = searchSessionFull(page, "needle");
    assert.deepEqual(result.hits.map((hit) => hit.itemId), ["w1", "p1"]);
    assert.equal(result.searchedTurns, 1);
  });
});