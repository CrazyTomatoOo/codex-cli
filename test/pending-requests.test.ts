import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PendingRequestStore } from "../src/backend/pending-requests.js";

/**
 * `pendingServerRequests` is the single source of truth for outstanding server requests
 * (`interaction-approvals-steer.md` §0/§3): strictly FIFO, one settle path, idempotent.
 */

function entry(requestId: number, overrides: { threadId?: string; turnId?: string; kind?: "command" | "file-change" | "permissions" } = {}) {
  return {
    requestId,
    kind: overrides.kind ?? ("command" as const),
    threadId: overrides.threadId ?? "thread-1",
    turnId: overrides.turnId ?? "turn-1",
    itemId: `item-${String(requestId)}`,
    params: { requestId },
  };
}

describe("PendingRequestStore", () => {
  it("keeps pending requests in strict arrival order", () => {
    const store = new PendingRequestStore();
    store.add(entry(11));
    store.add(entry(7));
    store.add(entry(3));

    assert.deepEqual(store.list().map((pending) => pending.requestId), [11, 7, 3]);
    assert.equal(store.first()?.requestId, 11);
    assert.equal(store.size, 3);
  });

  it("ignores a duplicate request id instead of reordering or replacing the entry", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));
    const duplicate = store.add(entry(1));

    assert.equal(duplicate, false);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [1, 2]);
    assert.equal(store.size, 2);
  });

  it("settles by request id once: the second call is a no-op", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));

    assert.equal(store.settle(1)?.requestId, 1);
    assert.equal(store.settle(1), undefined);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [2]);
  });

  it("sweeps only the entries belonging to the completed turn, preserving FIFO for the rest", () => {
    const store = new PendingRequestStore();
    store.add(entry(1, { turnId: "turn-a" }));
    store.add(entry(2, { turnId: "turn-b" }));
    store.add(entry(3, { turnId: "turn-a" }));

    const swept = store.settleTurn("turn-a");

    assert.deepEqual(swept.map((pending) => pending.requestId), [1, 3]);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [2]);
  });

  it("clears every remaining entry exactly once", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));

    assert.deepEqual(store.clear().map((pending) => pending.requestId), [1, 2]);
    assert.equal(store.size, 0);
    assert.deepEqual(store.clear(), []);
  });

  it("keys by the request id, never by an item id (separate id spaces)", () => {
    const store = new PendingRequestStore();
    store.add({ ...entry(5), itemId: "shared-id" });

    assert.equal(store.get("shared-id"), undefined);
    assert.equal(store.get(5)?.itemId, "shared-id");
  });
});