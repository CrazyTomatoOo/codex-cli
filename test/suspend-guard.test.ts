import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { installSuspendGuard, isSuspendKey, SUSPEND_TOAST } from "../src/ui/suspend-guard.js";

/**
 * `lifecycle-and-resume.md` §2.2 (and `docs/spec/README.md` invariant 9): the first release
 * does **not** allow `Ctrl+Z` to suspend. While the TUI owns the terminal, suspending would
 * leave the app-server writing into a stopped stdout pipe until the OS buffer fills and the
 * backend deadlocks. So `SIGTSTP` is intercepted and a toast points at `/quit` / idle
 * double-Ctrl+C instead.
 *
 * Under a raw-mode terminal (`ISIG` off) `Ctrl+Z` never becomes a signal; it arrives as the
 * byte `0x1a`, so both paths are covered here.
 */

class FakeSignals {
  readonly listeners = new Set<() => void>();

  onSignal = (listener: () => void): void => {
    this.listeners.add(listener);
  };

  offSignal = (listener: () => void): void => {
    this.listeners.delete(listener);
  };

  fire(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

describe("suspend guard", () => {
  it("recognises the raw Ctrl+Z byte", () => {
    assert.equal(isSuspendKey("\x1a"), true);
    assert.equal(isSuspendKey("a"), false);
    assert.equal(isSuspendKey("\x1b[90~"), false);
    assert.equal(isSuspendKey(""), false);
  });

  it("toasts instead of suspending on SIGTSTP", () => {
    const signals = new FakeSignals();
    const toasts: string[] = [];
    const dispose = installSuspendGuard({
      toast: (message) => toasts.push(message),
      onSignal: signals.onSignal,
      offSignal: signals.offSignal,
    });

    signals.fire();

    assert.deepEqual(toasts, [SUSPEND_TOAST]);
    assert.match(SUSPEND_TOAST, /不支持挂起/);
    assert.match(SUSPEND_TOAST, /\/quit/);
    assert.match(SUSPEND_TOAST, /Ctrl\+C/);

    dispose();
    assert.equal(signals.listeners.size, 0, "shutdown removes the handler");
  });

  it("is idempotent: double dispose unregisters once and never throws", () => {
    const signals = new FakeSignals();
    let unregisters = 0;
    const dispose = installSuspendGuard({
      toast: () => {},
      onSignal: signals.onSignal,
      offSignal: (listener) => {
        unregisters += 1;
        signals.offSignal(listener);
      },
    });

    dispose();
    dispose();
    assert.equal(unregisters, 1);
  });
});