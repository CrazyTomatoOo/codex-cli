import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

/**
 * Focus-reporting adapter for the terminal (`reconnect-and-retry.md` §4.3).
 *
 * pi-tui enables `?1004h` but consumes the `FOCUS_IN`/`FOCUS_OUT` reports before application
 * input listeners see them, and exposes no focus state. This thin `Terminal` wrapper observes
 * the reports on their way in and then delegates unchanged.
 *
 * `supported` starts false: a terminal that never reports focus would otherwise produce
 * false-positive "window unfocused" notifications. `focused` is `null` until the first report.
 */

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

export interface TerminalFocusTracker {
  readonly terminal: Terminal;
  readonly supported: boolean;
  readonly focused: boolean | null;
}

class FocusTrackingTerminal implements Terminal {
  private readonly inner: Terminal;
  private reporting = false;
  private focusedValue: boolean | null = null;

  constructor(inner: Terminal) {
    this.inner = inner;
  }

  get supported(): boolean {
    return this.reporting;
  }

  get focused(): boolean | null {
    return this.focusedValue;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inner.start((data) => {
      if (data === FOCUS_IN || data === FOCUS_OUT) {
        this.reporting = true;
        this.focusedValue = data === FOCUS_IN;
      }
      onInput(data);
    }, onResize);
  }

  stop(): void {
    this.inner.stop();
  }

  restoreOnExit?(before: string, after: string): void {
    this.inner.restoreOnExit?.(before, after);
  }

  drainInput(maxMs?: number, idleMs?: number): Promise<void> {
    return this.inner.drainInput(maxMs, idleMs);
  }

  write(data: string): void {
    this.inner.write(data);
  }

  get columns(): number {
    return this.inner.columns;
  }

  get rows(): number {
    return this.inner.rows;
  }

  get kittyProtocolActive(): boolean {
    return this.inner.kittyProtocolActive;
  }

  moveBy(lines: number): void {
    this.inner.moveBy(lines);
  }

  hideCursor(): void {
    this.inner.hideCursor();
  }

  showCursor(): void {
    this.inner.showCursor();
  }

  clearLine(): void {
    this.inner.clearLine();
  }

  clearFromCursor(): void {
    this.inner.clearFromCursor();
  }

  clearScreen(): void {
    this.inner.clearScreen();
  }

  setTitle(title: string): void {
    this.inner.setTitle(title);
  }

  setProgress(active: boolean): void {
    this.inner.setProgress(active);
  }

  setProgramStatus(status: ProgramStatus): void {
    this.inner.setProgramStatus(status);
  }
}

export function trackTerminalFocus(terminal: Terminal): TerminalFocusTracker & { terminal: Terminal } {
  const tracking = new FocusTrackingTerminal(terminal);
  return {
    terminal: tracking,
    get supported() {
      return tracking.supported;
    },
    get focused() {
      return tracking.focused;
    },
  };
}