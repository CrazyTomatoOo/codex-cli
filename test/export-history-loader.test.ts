import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SessionStore } from "../src/backend/session-store.js";
import {
  EXPORT_HISTORY_PAGE_LIMIT,
  ExportHistoryLoader,
  exportProgressMessage,
} from "../src/ui/export/history-loader.js";

/**
 * Fake `thread/turns/list`: pages are queued per cursor so the test can assert the wire params
 * and prove the requests are serial and the cursor is passed through verbatim.
 */
class FakeHistoryPort {
  readonly requests: { method: string; params: Record<string, unknown> }[] = [];
  readonly #responses: unknown[] = [];
  inFlight = 0;
  maxInFlight = 0;
  readonly #errors = new Map<number, Error>();
  responseDelay = 0;

  /** Queues one page response in request order. */
  respond(page: { data: readonly unknown[]; nextCursor: string | null }): void {
    this.#responses.push({ data: page.data, nextCursor: page.nextCursor, backwardsCursor: null });
  }

  failRequest(index: number, error: Error): void {
    this.#errors.set(index, error);
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const record = params as Record<string, unknown>;
    this.requests.push({ method, params: record });
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.responseDelay > 0) await new Promise((resolve) => setTimeout(resolve, this.responseDelay));
      const error = this.#errors.get(this.requests.length - 1);
      if (error !== undefined) throw error;
      const next = this.#responses.shift();
      return (next ?? { data: [], nextCursor: null }) as T;
    } finally {
      this.inFlight -= 1;
    }
  }
}

function rawTurn(id: string, items: readonly unknown[]): Record<string, unknown> {
  return { id, status: "completed", items, error: null, startedAt: 1, completedAt: 2 };
}

function item(id: string, text: string): Record<string, unknown> {
  return { type: "userMessage", id, content: [{ type: "text", text }] };
}

function loadedStore(): SessionStore {
  const store = new SessionStore({ threadId: "thread-export", historyMode: "paginated" });
  store.replaceHistory([rawTurn("t7", [item("u7", "loaded seven")]), rawTurn("t8", [item("u8", "loaded eight")])], "cursor-1");
  return store;
}

describe("pre-export history loading", () => {
  it("pages with limit 20, the store cursor verbatim and one request in flight", async () => {
    const store = loadedStore();
    const port = new FakeHistoryPort();
    port.responseDelay = 1;
    port.respond({ data: [rawTurn("t6", [item("u6", "six")]), rawTurn("t5", [item("u5", "five")])], nextCursor: "cursor-2" });
    port.respond({ data: [rawTurn("t4", [item("u4", "four")]), rawTurn("t3", [item("u3", "three")])], nextCursor: null });

    const progress: number[] = [];
    const loader = new ExportHistoryLoader({
      port,
      store,
      onProgress: (count) => progress.push(count),
    });
    const outcome = await loader.loadRemaining();

    assert.equal(outcome.kind, "complete");
    assert.equal(port.maxInFlight, 1, "requests are strictly serial");
    assert.equal(port.requests.length, 2);
    for (const request of port.requests) {
      assert.equal(request.method, "thread/turns/list");
      assert.equal(request.params.limit, EXPORT_HISTORY_PAGE_LIMIT);
      assert.equal(request.params.sortDirection, "desc");
      assert.equal(request.params.itemsView, "full");
      assert.equal(request.params.threadId, "thread-export");
    }
    assert.equal(port.requests[0]?.params.cursor, "cursor-1");
    assert.equal(port.requests[1]?.params.cursor, "cursor-2");
    assert.deepEqual(progress, [2, 4]);
    assert.equal(exportProgressMessage(4), "正在加载完整历史用于导出（已拉取 4 轮）…");
  });

  it("merges older pages ascending by turn id and leaves the mounted timeline untouched", async () => {
    const store = loadedStore();
    const port = new FakeHistoryPort();
    // Page 1 overlaps the loaded boundary (t7): the page repeats it with fewer items.
    port.respond({ data: [rawTurn("t7", []), rawTurn("t6", [item("u6", "six")])], nextCursor: "cursor-2" });
    port.respond({ data: [rawTurn("t5", [item("u5", "five")])], nextCursor: null });

    const loader = new ExportHistoryLoader({ port, store });
    const outcome = await loader.loadRemaining();
    assert.equal(outcome.kind, "complete");

    assert.deepEqual(store.exportTurns.map((turn) => turn.id), ["t5", "t6", "t7", "t8"]);
    // The overlapping turn keeps the live copy (its item is not dropped by the sparser page).
    assert.equal(store.exportTurns.find((turn) => turn.id === "t7")?.items.length, 1);
    // The mounted view and its cursor did not move, so no re-render / scroll jump.
    assert.deepEqual(store.turns.map((turn) => turn.id), ["t7", "t8"]);
    assert.equal(store.nextCursor, "cursor-1");
  });

  it("never writes a file on a failed page: the outcome keeps the loaded turns for triage", async () => {
    const store = loadedStore();
    const port = new FakeHistoryPort();
    port.respond({ data: [rawTurn("t6", [item("u6", "six")])], nextCursor: "cursor-2" });
    port.failRequest(1, new Error("socket hang up"));

    const outcome = await new ExportHistoryLoader({ port, store }).loadRemaining();
    assert.equal(outcome.kind, "partial");
    assert.equal(outcome.fetchedTurns, 1);
    assert.match(outcome.message, /socket hang up/);
    assert.deepEqual(outcome.turns.map((turn) => turn.id), ["t6", "t7", "t8"]);
  });

  it("can be cancelled between pages without touching the store twice", async () => {
    const store = loadedStore();
    const port = new FakeHistoryPort();
    port.respond({ data: [rawTurn("t6", [item("u6", "six")])], nextCursor: "cursor-2" });
    port.respond({ data: [rawTurn("t5", [item("u5", "five")])], nextCursor: null });

    const loader = new ExportHistoryLoader({
      port,
      store,
      onProgress: () => loader.cancel(),
    });
    const outcome = await loader.loadRemaining();
    assert.equal(outcome.kind, "cancelled");
    assert.equal(port.requests.length, 1);
    assert.equal(store.nextCursor, "cursor-1");
  });

  it("is a no-op when the cursor is already null", async () => {
    const store = loadedStore();
    store.setNextCursor(null);
    const port = new FakeHistoryPort();
    const outcome = await new ExportHistoryLoader({ port, store }).loadRemaining();
    assert.equal(outcome.kind, "already-complete");
    assert.equal(outcome.fetchedTurns, 0);
    assert.equal(port.requests.length, 0);
  });
});