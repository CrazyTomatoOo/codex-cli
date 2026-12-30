/**
 * `Ctrl+Z` (`SIGTSTP`) interception (`keybindings-and-commands.md` §4/ ticket #27).
 *
 * Suspending a full-screen TUI leaves the terminal in the alternate screen with mouse
 * tracking on, so the shell prompt is painted over a broken frame. We refuse the suspend and
 * tell the user the supported exits instead. A ticket #26 duplicate of this behaviour is
 * expected; the whole feature lives in this one function so the merger can dedupe it.
 */

/** The exit hatches named in the toast: `/quit`, or idle double `Ctrl+C`. */
export const SUSPEND_UNSUPPORTED_MESSAGE =
  "不支持挂起（Ctrl+Z）：可用 /quit 退出，或空闲时连按两次 Ctrl+C";

export interface SignalSource {
  on(event: "SIGTSTP", listener: () => void): unknown;
  off(event: "SIGTSTP", listener: () => void): unknown;
}

export interface SuspendGuardOptions {
  /** Shows the non-fatal toast (the app's flash). */
  readonly notify: (message: string) => void;
  /** Defaults to the real process; tests inject an emitter. */
  readonly signals?: SignalSource;
}

/** Installs the guard and returns the disposer (call it on shutdown). */
export function installSuspendGuard(options: SuspendGuardOptions): () => void {
  const signals = options.signals ?? process;
  const handler = (): void => {
    options.notify(SUSPEND_UNSUPPORTED_MESSAGE);
  };
  signals.on("SIGTSTP", handler);
  return () => {
    signals.off("SIGTSTP", handler);
  };
}
