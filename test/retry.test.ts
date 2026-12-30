import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SessionItem, SessionTurn } from "../src/backend/session-store.js";
import { latestFailedTurn, retryInputForTurn } from "../src/backend/retry.js";

const base = { revision: 0, startedAtMs: null, completedAtMs: null };

function user(id: string, text: string, images: readonly string[] = []): SessionItem {
  return { ...base, id, kind: "userMessage", clientId: null, text, images };
}

function agent(id: string): SessionItem {
  return { ...base, id, kind: "agentMessage", text: "ok", phase: null };
}

function turn(id: string, status: SessionTurn["status"], items: readonly SessionItem[]): SessionTurn {
  return { id, status, items, error: null, plan: null, startedAt: null, completedAt: null };
}

describe("failed-turn retry input", () => {
  it("selects only the most recent failed turn, never an interrupted one", () => {
    const turns = [
      turn("turn-1", "failed", [user("u1", "first failure")]),
      turn("turn-2", "interrupted", [user("u2", "stopped")]),
      turn("turn-3", "failed", [user("u3", "latest failure")]),
    ];
    assert.equal(latestFailedTurn(turns)?.id, "turn-3");
    assert.equal(latestFailedTurn([turn("turn-2", "interrupted", [])]), undefined);
  });

  it("re-sends the failed turn's own user message with text and image paths", () => {
    const turns = [
      turn("turn-1", "completed", [user("u1", "first"), agent("a1")]),
      turn("turn-2", "failed", [user("u2", "make the test pass", ["/tmp/a.png"]), agent("a2")]),
    ];

    assert.deepEqual(retryInputForTurn(turns, "turn-2"), {
      text: "make the test pass",
      images: ["/tmp/a.png"],
    });
  });

  it("falls back to the nearest previous user message when the failed turn has none", () => {
    const turns = [
      turn("turn-1", "completed", [user("u1", "original prompt")]),
      turn("turn-2", "failed", [agent("a2")]),
    ];

    assert.deepEqual(retryInputForTurn(turns, "turn-2"), { text: "original prompt", images: [] });
  });

  it("returns undefined when there is no input to replay", () => {
    const turns = [turn("turn-1", "failed", [agent("a1")])];
    assert.equal(retryInputForTurn(turns, "turn-1"), undefined);
    assert.equal(retryInputForTurn(turns, "missing"), undefined);
  });

  it("does not invent a retry from an interrupted turn's status", () => {
    const turns = [
      turn("turn-1", "completed", [user("u1", "hello")]),
      turn("turn-2", "interrupted", [user("u2", "stop")]),
    ];
    assert.equal(retryInputForTurn(turns, "turn-2", { requireFailed: true }), undefined);
    assert.deepEqual(retryInputForTurn(turns, "turn-2"), { text: "stop", images: [] });
  });
});
