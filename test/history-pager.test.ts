import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ThreadStartInfo } from "../src/backend/backend.js";
import { HistoryPager, type HistoryPort } from "../src/backend/history-pager.js";
import { SessionStore } from "../src/backend/session-store.js";
import { RpcError } from "../src/protocol/rpc-client.js";

const THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";

function threadInfo(threadId = THREAD): ThreadStartInfo {
  return {
    threadId,
    cwd: "/tmp/codex-tui-work",
    model: "gpt-6.3-astra",
    reasoningEffort: "medium",
    approvalPolicy: "on-request",
    sandbox: "read-only",
    historyMode: "paginated",
  };
}

function turn(id: string, marker: string): Record<string, unknown> {
  return {
    id,
    status: "completed",
    items: [
      {
        type: "userMessage",
        id: `${id}-user`,
        clientId: null,
        content: [{ type: "text", text: marker, text_elements: [] }],
      },
    ],
    error: null,
    itemsView: "full",
    startedAt: 1,
    completedAt: 2,
  };
}

class ScriptedPort implements HistoryPort {
  readonly resumeCalls: { threadId: string; options: unknown }[] = [];
  readonly forkCalls: { threadId: string; options: unknown }[] = [];
  readonly requests: { method: string; params: unknown }[] = [];
  readonly responses = new Map<string, unknown[]>();
  readonly errors = new Map<string, Error[]>();
  readonly thread = threadInfo();

  pushResponse(method: string, response: unknown): void {
    const queue = this.responses.get(method) ?? [];
    queue.push(response);
    this.responses.set(method, queue);
  }

  pushError(method: string, error: Error): void {
    const queue = this.errors.get(method) ?? [];
    queue.push(error);
    this.errors.set(method, queue);
  }

  resumeThread(threadId: string, options?: { modelProvider?: string | null }): Promise<ThreadStartInfo> {
    this.resumeCalls.push({ threadId, options });
    return Promise.resolve({ ...this.thread, threadId });
  }

  forkThread(threadId: string, options?: { modelProvider?: string | null }): Promise<ThreadStartInfo> {
    this.forkCalls.push({ threadId, options });
    return Promise.resolve({ ...this.thread, threadId: "forked-thread" });
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    const error = this.errors.get(method)?.shift();
    if (error !== undefined) return Promise.reject(error);
    const response = this.responses.get(method)?.shift();
    if (response !== undefined) return Promise.resolve(response as T);
    return Promise.resolve({ data: [], nextCursor: null } as T);
  }
}

describe("HistoryPager two-step restore", () => {
  it("resumes without turns, then pages with the exact stable params and reverses locally", async () => {
    const port = new ScriptedPort();
    port.pushResponse("thread/turns/list", {
      data: [turn("turn-2", "newest"), turn("turn-1", "oldest")],
      nextCursor: "OPAQUE==cursor::42",
      backwardsCursor: null,
    });
    const store = new SessionStore();
    const pager = new HistoryPager({ port, store });

    const outcome = await pager.restore(THREAD);

    assert.equal(outcome.kind, "restored");
    assert.equal(port.resumeCalls.length, 1);
    assert.equal(port.resumeCalls[0]?.threadId, THREAD);

    assert.deepEqual(port.requests, [
      {
        method: "thread/turns/list",
        params: { threadId: THREAD, limit: 5, sortDirection: "desc", itemsView: "full" },
      },
    ]);
    assert.deepEqual(store.turns.map((entry) => entry.id), ["turn-1", "turn-2"]);
    assert.equal(store.turns[0]?.items[0]?.kind === "userMessage" ? store.turns[0].items[0].text : "", "oldest");
    assert.equal(store.nextCursor, "OPAQUE==cursor::42");
    assert.equal(store.historyMode, "paginated");
    assert.equal(store.threadId, THREAD);
  });
});
async function restoredPager(nextCursor = "cursor-A"): Promise<{ port: ScriptedPort; store: SessionStore; pager: HistoryPager }> {
  const port = new ScriptedPort();
  port.pushResponse("thread/turns/list", { data: [turn("turn-2", "newest")], nextCursor });
  const store = new SessionStore();
  const pager = new HistoryPager({ port, store });
  await pager.restore(THREAD);
  return { port, store, pager };
}

describe("HistoryPager upward paging", () => {
  it("passes the cursor through verbatim, serialises requests and keeps it on failure", async () => {
    const { port, store, pager } = await restoredPager("cursor-A");
    port.pushResponse("thread/turns/list", { data: [turn("turn-1", "older")], nextCursor: "cursor-B" });

    const first = pager.loadOlderPage();
    const overlapping = await pager.loadOlderPage();

    assert.equal(overlapping.kind, "busy", "a second page request is refused while one is in flight");
    const page = await first;
    assert.equal(page.kind, "page");
    assert.deepEqual(port.requests[1], {
      method: "thread/turns/list",
      params: { threadId: THREAD, cursor: "cursor-A", limit: 5, sortDirection: "desc", itemsView: "full" },
    });
    assert.deepEqual(store.turns.map((entry) => entry.id), ["turn-1", "turn-2"]);
    assert.equal(store.nextCursor, "cursor-B");

    port.pushError("thread/turns/list", new Error("network down"));
    const failed = await pager.loadOlderPage();
    assert.equal(failed.kind, "error");
    assert.equal(store.nextCursor, "cursor-B", "the cursor is preserved for [重试加载]");

    port.pushResponse("thread/turns/list", { data: [], nextCursor: null });
    const retried = await pager.loadOlderPage();
    assert.equal(retried.kind, "page");
    assert.deepEqual(port.requests[3]?.params, {
      threadId: THREAD,
      cursor: "cursor-B",
      limit: 5,
      sortDirection: "desc",
      itemsView: "full",
    });
    assert.equal(store.nextCursor, null);
    assert.equal((await pager.loadOlderPage()).kind, "no-more");
  });
});

describe("HistoryPager conflict triage", () => {
  it("reports an active writer conflict without touching the store", async () => {
    const port = new ScriptedPort();
    port.resumeThread = () =>
      Promise.reject(new RpcError(-32600, "thread 01a2 already has an active writer"));
    const store = new SessionStore();
    const pager = new HistoryPager({ port, store });

    const outcome = await pager.restore(THREAD);
    assert.equal(outcome.kind, "writer-conflict");
    assert.match(outcome.kind === "writer-conflict" ? outcome.message : "", /already has an active writer/);
    assert.equal(store.turns.length, 0);
  });

  it("reports a model provider mismatch and retries with the current provider explicitly", async () => {
    const port = new ScriptedPort();
    port.resumeThread = (threadId, options) => {
      port.resumeCalls.push({ threadId, options });
      if (options?.modelProvider === undefined) {
        return Promise.reject(
          new RpcError(-32600, "model provider mismatch", { type: "modelProviderMismatch" }),
        );
      }
      return Promise.resolve(threadInfo(threadId));
    };
    port.pushResponse("thread/turns/list", { data: [turn("turn-1", "one")], nextCursor: null });
    const store = new SessionStore();
    const pager = new HistoryPager({ port, store });

    const failed = await pager.restore(THREAD);
    assert.equal(failed.kind, "provider-mismatch");

    const retried = await pager.restore(THREAD, { modelProvider: "current-provider" });
    assert.equal(retried.kind, "restored");
    assert.deepEqual(port.resumeCalls.map((call) => call.options), [undefined, { modelProvider: "current-provider" }]);
    assert.deepEqual(store.turns.map((entry) => entry.id), ["turn-1"]);
  });
});

describe("HistoryPager read-only and legacy", () => {
  it("read-only browsing pages without ever calling thread/resume", async () => {
    const port = new ScriptedPort();
    port.pushResponse("thread/turns/list", { data: [turn("turn-1", "one")], nextCursor: "c1" });
    const store = new SessionStore();
    const pager = new HistoryPager({ port, store });

    const outcome = await pager.restore(THREAD, { readOnly: true, historyMode: "paginated" });
    assert.equal(outcome.kind, "restored");
    assert.equal(port.resumeCalls.length, 0, "read-only must not acquire a writer");
    assert.equal(store.mode, "read-only");
    assert.equal(store.historyMode, "paginated");
    assert.equal(store.getItem(`${turn("turn-1", "one").id}-user`)?.item.kind, "userMessage");
  });

  it("legacy paging failures surface a fork suggestion instead of hanging", async () => {
    const port = new ScriptedPort();
    port.resumeThread = (threadId) => Promise.resolve({ ...threadInfo(threadId), historyMode: "legacy" });
    port.pushError("thread/turns/list", new RpcError(-32600, `thread not loaded: ${THREAD}`));
    const store = new SessionStore();
    const pager = new HistoryPager({ port, store });

    const outcome = await pager.restore(THREAD);
    assert.equal(outcome.kind, "legacy-unsupported");
    assert.match(outcome.kind === "legacy-unsupported" ? outcome.message : "", /分叉/);
    assert.match(outcome.kind === "legacy-unsupported" ? outcome.message : "", /thread\/fork/);

    // A later paging failure is also classified, not thrown.
    port.resumeThread = (threadId) => Promise.resolve({ ...threadInfo(threadId), historyMode: "legacy" });
    port.pushResponse("thread/turns/list", { data: [turn("turn-2", "two")], nextCursor: "legacy-cursor" });
    const pager2 = new HistoryPager({ port, store });
    assert.equal((await pager2.restore(THREAD)).kind, "restored");

    port.pushError("thread/turns/list", new RpcError(-32601, "thread/items/list is not supported yet"));
    const older = await pager2.loadOlderPage();
    assert.equal(older.kind, "legacy-unsupported");
    assert.match(older.kind === "legacy-unsupported" ? older.message : "", /分叉/);
  });
});
