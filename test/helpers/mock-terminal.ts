import type { Terminal, ProgramStatus } from "@earendil-works/pi-tui";

/**
 * In-memory `Terminal` implementing the real pi-tui contract, including `start(onInput)`.
 *
 * `writes` accumulates every byte the TUI emits (start/stop banners, whole frames, flash),
 * `feed()` injects input the way `ProcessTerminal` would emit it (one complete sequence per
 * call), and `order` lets tests observe cross-component sequencing.
 */
export class MockTerminal implements Terminal {
  readonly writes: string[] = [];
  started = false;
  inputHandler: ((data: string) => void) | undefined;
  resizeHandler: (() => void) | undefined;
  title = "";
  progress = false;
  programStatus: ProgramStatus | undefined;
  cursorHidden = false;

  private currentColumns: number;
  private currentRows: number;
  private readonly kitty: boolean;
  private readonly order: string[] | undefined;

  constructor(columns = 80, rows = 24, options: { kittyProtocolActive?: boolean; order?: string[] } = {}) {
    this.currentColumns = columns;
    this.currentRows = rows;
    this.kitty = options.kittyProtocolActive ?? false;
    this.order = options.order;
  }

  get columns(): number {
    return this.currentColumns;
  }

  get rows(): number {
    return this.currentRows;
  }

  get kittyProtocolActive(): boolean {
    return this.kitty;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true;
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
    this.order?.push("terminal.start");
  }

  stop(): void {
    this.started = false;
    this.order?.push("terminal.stop");
  }

  write(data: string): void {
    this.writes.push(data);
    this.order?.push("terminal.write");
  }

  moveBy(lines: number): void {
    this.writes.push(`\x1b[${lines}A`);
  }

  hideCursor(): void {
    this.cursorHidden = true;
    this.writes.push("\x1b[?25l");
  }

  showCursor(): void {
    this.cursorHidden = false;
    this.writes.push("\x1b[?25h");
  }

  clearLine(): void {
    this.writes.push("\x1b[2K");
  }

  clearFromCursor(): void {
    this.writes.push("\x1b[0J");
  }

  clearScreen(): void {
    this.writes.push("\x1b[2J");
  }

  setTitle(title: string): void {
    this.title = title;
  }

  setProgress(active: boolean): void {
    this.progress = active;
  }

  setProgramStatus(status: ProgramStatus): void {
    this.programStatus = status;
  }

  async drainInput(): Promise<void> {
    // No pending kernel-side input in tests.
  }

  /** Injects one complete input sequence, as `ProcessTerminal` would. */
  feed(data: string): void {
    if (!this.inputHandler) throw new Error("terminal was not started");
    this.inputHandler(data);
  }

  /** Types printable text as its own event (never mix it with Enter). */
  type(text: string): void {
    this.feed(text);
  }

  /** Presses Enter as its own event; a single chunk containing \r is treated as a paste. */
  pressEnter(): void {
    this.feed("\r");
  }

  resize(columns: number, rows: number): void {
    this.currentColumns = columns;
    this.currentRows = rows;
    this.resizeHandler?.();
  }

  all(): string {
    return this.writes.join("");
  }
}