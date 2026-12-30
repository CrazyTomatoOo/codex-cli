/**
 * `account/rateLimits/read` parsing and the 30-second coalescing poller.
 * Spec: `timeline-layout.md` §5 ("限流经 account/rateLimits/read 拉取合并最小 30s 节流").
 */

import type { RateWindowSummary } from "./footer-segments.js";

export interface RateLimitPollerOptions {
  readonly request: () => Promise<unknown>;
  readonly onUpdate: (windows: readonly RateWindowSummary[]) => void;
  /** Minimum spacing between reads; defaults to 30s. */
  readonly minIntervalMs?: number;
}

export class RateLimitPoller {
  private readonly request: () => Promise<unknown>;
  private readonly onUpdate: (windows: readonly RateWindowSummary[]) => void;
  private readonly minIntervalMs: number;
  private lastPollAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<boolean> | undefined;

  constructor(options: RateLimitPollerOptions) {
    this.request = options.request;
    this.onUpdate = options.onUpdate;
    this.minIntervalMs = options.minIntervalMs ?? 30_000;
  }

  /**
   * Returns `true` when a request actually happened, `false` when throttled. Concurrent
   * callers share the in-flight promise, so a burst still produces one read.
   */
  poll(now: number): Promise<boolean> {
    if (this.inFlight !== undefined) return this.inFlight;
    if (now - this.lastPollAt < this.minIntervalMs) return Promise.resolve(false);

    this.lastPollAt = now;
    const inFlight = this.request()
      .then((raw) => {
        const windows = parseRateLimits(raw);
        if (windows.length > 0) this.onUpdate(windows);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = inFlight;
    return inFlight;
  }
}

interface RawRecord {
  readonly [key: string]: unknown;
}

function asRecord(value: unknown): RawRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RawRecord) : undefined;
}

export function parseRateLimits(raw: unknown): RateWindowSummary[] {
  const root = asRecord(raw);
  if (root === undefined) return [];

  let snapshot = asRecord(root.rateLimits);
  if (snapshot === undefined) {
    const byLimit = asRecord(root.rateLimitsByLimitId);
    if (byLimit !== undefined) {
      for (const value of Object.values(byLimit)) {
        snapshot = asRecord(value);
        if (snapshot !== undefined) break;
      }
    }
  }
  if (snapshot === undefined) return [];

  const windows: RateWindowSummary[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const window = asRecord(snapshot[key]);
    if (window === undefined) continue;
    const used = window.usedPercent;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const duration = typeof window.windowDurationMins === "number" ? window.windowDurationMins : null;
    windows.push({
      label: rateWindowLabel(duration),
      remainingPercent: Math.min(100, Math.max(0, 100 - used)),
    });
  }
  return windows;
}

export function rateWindowLabel(durationMins: number | null): string {
  if (durationMins === null || durationMins <= 0) return "额度";
  if (durationMins === 10_080) return "周";
  if (durationMins === 1_440) return "24h";
  if (durationMins % 60 === 0) return `${String(durationMins / 60)}h`;
  return `${String(durationMins)}m`;
}