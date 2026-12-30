import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { installSuspendGuard, SUSPEND_UNSUPPORTED_MESSAGE } from "../src/ui/suspend-guard.js";

class FakeSignals {
  private readonly listeners = new Map<string, Set<() => void>>();

  on(event: string, listener: () => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  off(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  count(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

describe("SIGTSTP interception", () => {
  it("does not suspend and toasts the supported exits", () => {
    const signals = new FakeSignals();
    const messages: string[] = [];
    const dispose = installSuspendGuard({ notify: (message) => messages.push(message), signals });

    signals.emit("SIGTSTP");
    assert.deepEqual(messages, [SUSPEND_UNSUPPORTED_MESSAGE]);
    assert.match(messages[0] ?? "", /\/quit/);
    assert.match(messages[0] ?? "", /Ctrl\+C/);

    dispose();
  });

  it("removes the listener on dispose so shutdown leaves no SIGTSTP handler", () => {
    const signals = new FakeSignals();
    const messages: string[] = [];
    const dispose = installSuspendGuard({ notify: (message) => messages.push(message), signals });
    assert.equal(signals.count("SIGTSTP"), 1);
    dispose();
    assert.equal(signals.count("SIGTSTP"), 0);
    signals.emit("SIGTSTP");
    assert.deepEqual(messages, []);
  });
});
