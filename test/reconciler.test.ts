import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planReconciliation, type ReconcileInput } from "../src/backend/reconciler.js";

function turn(id: string, status: string, items: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { id, status, items };
}

const ITEM_A = { id: "item-a", type: "agentMessage" };
const ITEM_B = { id: "item-b", type: "commandExecution" };
const ITEM_C = { id: "item-c", type: "agentMessage" };

function input(overrides: Partial<ReconcileInput> = {}): ReconcileInput {
  return {
    localTurns: [
      { id: "turn-1", items: [{ id: "item-a", inProgress: true }] },
      { id: "turn-2", items: [{ id: "item-b", inProgress: true }] },
    ],
    serverTurns: [turn("turn-2", "interrupted", [ITEM_A, ITEM_B])],
    threadStatus: "idle",
    pendingSteerClientIds: [],
    ...overrides,
  };
}

describe("reconnect reconciliation plan", () => {
  it("ends every local spinner the server does not confirm and marks the disconnect", () => {
    const plan = planReconciliation(input());

    assert.deepEqual([...plan.interruptedItemIds].sort(), ["item-a", "item-b"]);
    assert.equal(plan.activeTurnId, null);
    assert.equal(plan.insertDivider, true);
  });

  it("re-claims the active turn when the server really is still running it", () => {
    const plan = planReconciliation(
      input({
        serverTurns: [turn("turn-2", "inProgress", [ITEM_A, { ...ITEM_B, status: "inProgress" }])],
        threadStatus: "active",
      }),
    );

    assert.equal(plan.activeTurnId, "turn-2");
    assert.deepEqual(plan.interruptedItemIds, [], "a confirmed inProgress item keeps its spinner");
    assert.equal(plan.insertDivider, false);
  });

  it("backfills missing items in their original order without duplicating or reordering", () => {
    const plan = planReconciliation(
      input({
        localTurns: [{ id: "turn-1", items: [{ id: "item-a", inProgress: false }] }],
        serverTurns: [turn("turn-2", "completed", [ITEM_C, ITEM_B]), turn("turn-1", "completed", [ITEM_A])],
        threadStatus: "idle",
      }),
    );

    assert.deepEqual(plan.backfill, [
      { turnId: "turn-1", items: [] },
      { turnId: "turn-2", items: [ITEM_C, ITEM_B] },
    ]);
    assert.equal(plan.insertDivider, true, "the old turn has terminated");
  });

  it("matches optimistic steer cards to the server userMessage by clientId", () => {
    const plan = planReconciliation(
      input({
        serverTurns: [
          turn("turn-2", "inProgress", [
            { id: "msg-1", type: "userMessage", clientId: "client-1" },
            { id: "msg-2", type: "userMessage", clientId: "other" },
          ]),
        ],
        threadStatus: "active",
        pendingSteerClientIds: ["client-1", "client-2"],
      }),
    );

    assert.deepEqual(plan.steerMatched, [{ clientId: "client-1", itemId: "msg-1" }]);
    assert.deepEqual(plan.steerMissing, ["client-2"]);
  });

  it("only reads the server's latest two turns", () => {
    const plan = planReconciliation(
      input({
        localTurns: [{ id: "turn-1", items: [] }],
        serverTurns: [
          turn("turn-3", "completed", [ITEM_C]),
          turn("turn-2", "completed", [ITEM_B]),
          turn("turn-1", "completed", [ITEM_A]),
        ],
        threadStatus: "idle",
      }),
    );

    assert.deepEqual(plan.backfill, [
      { turnId: "turn-2", items: [ITEM_B] },
      { turnId: "turn-3", items: [ITEM_C] },
    ]);
    assert.equal(plan.backfill.some((entry) => entry.turnId === "turn-1"), false);
  });
});
