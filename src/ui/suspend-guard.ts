/**
 * `Ctrl+Z` / `SIGTSTP` interception (`lifecycle-and-resume.md` §2.2).
 *
 * The first release refuses to suspend: while the TUI owns the terminal, a stopped process
 * keeps the app-server alive, and its stdout writes fill the pipe buffer until the backend
 * blocks. Users are pointed at `/quit` (works mid-turn) or idle double-`Ctrl+C` instead.
 *
 * Two paths must be covered:
 * - a real `SIGTSTP` (external `kill -TSTP`, or a terminal with `ISIG` on): a signal handler
 *   replaces the default "stop" action;
 * - the raw byte `\x1a`: a raw-mode terminal never raises the signal, so `Ctrl+Z` arrives as
 *   input and the app's input listener consumes it.
 */

export const SUSPEND_TOAST = "不支持挂起运行，请使用 /quit 或空闲时双击 Ctrl+C 退出";

/** The raw-mode encoding of `Ctrl+Z`. */
export const SUSPEND_KEY = "\x1a";

export function isSuspendKey(data: string): boolean {
  return data === SUSPEND_KEY;
}

export interface SuspendGuardOptions {
  /** One-line toast (footer `flash`). Never throws out of the handler. */
  toast(message: string): void;
  onSignal?(listener: () => void): void;
  offSignal?(listener: () => void): void;
}

/**
 * Installs the `SIGTSTP` handler and returns an idempotent disposer. Registering a listener
 * is what suppresses the default stop action; the handler itself only toasts.
 */
export function installSuspendGuard(options: SuspendGuardOptions): () => void {
  const onSignal = options.onSignal ?? ((listener) => process.on("SIGTSTP", listener));
  const offSignal = options.offSignal ?? ((listener) => process.off("SIGTSTP", listener));
  const handler = (): void => {
    try {
      options.toast(SUSPEND_TOAST);
    } catch {
      // A toast must never take the process down from inside a signal handler.
    }
  };

  onSignal(handler);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    offSignal(handler);
  };
}