import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PendingRequestStore, declineResultFor } from "../src/backend/pending-requests.js";

/**
 * `codex.defer-request` (`interaction-approvals-steer.md` §3): suspending a request keeps its
 * entry — and its FIFO position — in `pendingServerRequests`, hides nothing at this layer and
 * answers nothing. Resuming clears the flag; the UI owns the dialog handle and the timers.
 */

function entry(
  requestId: number,
  overrides: { kind?: "command" | "question" | "elicitation"; turnId?: string } = {},
) {
  return {
    requestId,
    kind: overrides.kind ?? ("command" as const),
    threadId: "thread-1",
    turnId: overrides.turnId ?? "turn-1",
    itemId: `item-${String(requestId)}`,
    params: {},
  };
}

describe("PendingRequestStore suspend/resume", () => {
  it("keeps a suspended entry in FIFO place and skips it for the next presentation", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));

    const suspended = store.suspend(1);

    assert.equal(suspended?.requestId, 1);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [1, 2], "the entry stays queued");
    assert.equal(store.first()?.requestId, 1, "the suspended request is still first in FIFO order");
    assert.equal(store.firstSuspended()?.requestId, 1);
    assert.equal(store.firstActive()?.requestId, 2, "a new request may present while one is suspended");
    assert.equal(store.suspendedCount, 1);

    store.resume(1);
    assert.equal(store.firstSuspended(), undefined);
    assert.equal(store.firstActive()?.requestId, 1);
  });

  it("is idempotent and never drops or reorders entries", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));

    store.suspend(1);
    store.suspend(1);
    assert.equal(store.suspendedCount, 1);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [1, 2]);

    assert.equal(store.suspend(99), undefined, "unknown ids are no-ops");
    assert.equal(store.resume(99), undefined);
    store.resume(1);
    store.resume(1);
    assert.equal(store.suspendedCount, 0);
  });

  it("reveals the next suspended entry when one settles, and clears the flag on settle", () => {
    const store = new PendingRequestStore();
    store.add(entry(1));
    store.add(entry(2));
    store.add(entry(3));
    store.suspend(1);
    store.suspend(2);

    assert.equal(store.firstActive()?.requestId, 3);
    assert.deepEqual(store.settle(1)?.requestId, 1);
    assert.deepEqual(store.list().map((pending) => pending.requestId), [2, 3]);
    assert.equal(store.firstSuspended()?.requestId, 2);
  });

  it("keeps a suspended request's remaining timer budget on the entry", () => {
    const store = new PendingRequestStore();
    const added = store.add(entry(1));
    assert.equal(added, true);

    const pending = store.get(1);
    assert.ok(pending !== undefined);
    pending.suspended = true;
    pending.remainingTimeoutMs = 4_500;

    assert.equal(store.get(1)?.suspended, true);
    assert.equal(store.get(1)?.remainingTimeoutMs, 4_500);
  });
});

describe("decline results for every request kind", () => {
  it("questions skip with the empty answers map and elicitations decline with _meta null", () => {
    assert.deepEqual(declineResultFor("question"), { answers: {} });
    assert.deepEqual(declineResultFor("elicitation"), { action: "decline", content: null, _meta: null });
    assert.deepEqual(declineResultFor("command"), { decision: "decline" });
    assert.deepEqual(declineResultFor("permissions"), { permissions: {}, scope: "turn" });
  });
});