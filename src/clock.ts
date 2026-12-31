/**
 * Time and timer injection.
 *
 * The app, the RPC client and the process supervisor all take a `Clock` so tests can
 * drive the 2s double-Ctrl+C window, the 10s handshake deadline and the shutdown grace
 * periods without sleeping in real time.
 */

export type TimerId = number | NodeJS.Timeout;

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): TimerId;
  clearTimeout(id: TimerId): void;
  setInterval(callback: () => void, intervalMs: number): TimerId;
  clearInterval(id: TimerId): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (id) => clearTimeout(id as NodeJS.Timeout),
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (id) => clearInterval(id as NodeJS.Timeout),
};

/** Resolves after `ms` on the injected clock. */
export function delay(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimeout(resolve, ms);
  });
}

/** Resolves `true` if `ms` elapsed before `promise` settled, `false` otherwise. */
export async function settledWithin<T>(promise: Promise<T>, clock: Clock, ms: number): Promise<boolean> {
  let timer: TimerId | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = clock.setTimeout(() => resolve(false), ms);
  });
  const settled = promise.then(
    () => true,
    () => true,
  );
  const result = await Promise.race([settled, timeout]);
  if (timer !== undefined) clock.clearTimeout(timer);
  return result;
}