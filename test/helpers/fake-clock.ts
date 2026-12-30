import { type Clock, type TimerId } from "../../src/clock.js";

interface FakeTimer {
  readonly at: number;
  readonly callback: () => void;
  readonly intervalMs?: number;
}

/**
 * Deterministic clock for tests: timers only fire when `advance()` moves time, and
 * `pendingTimers` makes "all timers were cleared" directly assertable.
 */
export class FakeClock implements Clock {
  private currentTime: number;
  private nextId = 1;
  private readonly timers = new Map<number, FakeTimer>();

  constructor(startMs = 1_000_000) {
    this.currentTime = startMs;
  }

  now(): number {
    return this.currentTime;
  }

  setTimeout(callback: () => void, delayMs: number): TimerId {
    return this.schedule(callback, delayMs, undefined);
  }

  clearTimeout(id: TimerId): void {
    if (typeof id === "number") this.timers.delete(id);
  }

  setInterval(callback: () => void, intervalMs: number): TimerId {
    return this.schedule(callback, intervalMs, intervalMs);
  }

  clearInterval(id: TimerId): void {
    this.clearTimeout(id);
  }

  get pendingTimers(): number {
    return this.timers.size;
  }

  /** Advances the clock, firing every timer that becomes due (including newly scheduled ones). */
  advance(ms: number): void {
    const target = this.currentTime + ms;
    for (;;) {
      let nextId: number | undefined;
      let next: FakeTimer | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue;
        if (!next || timer.at < next.at) {
          next = timer;
          nextId = id;
        }
      }
      if (!next || nextId === undefined) break;

      this.currentTime = next.at;
      if (next.intervalMs === undefined) {
        this.timers.delete(nextId);
      } else {
        this.timers.set(nextId, {
          at: next.at + next.intervalMs,
          callback: next.callback,
          intervalMs: next.intervalMs,
        });
      }
      next.callback();
    }
    this.currentTime = target;
  }

  private schedule(callback: () => void, delayMs: number, intervalMs: number | undefined): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.currentTime + Math.max(0, delayMs), callback, intervalMs });
    return id;
  }
}