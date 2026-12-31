import { appendFile, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `OutputAccumulator` — the rolling in-memory tail plus temp-file spill for command output
 * (spec §7: previews never render thousands of rows; full-view/export read back on demand).
 *
 * The hot path (`append`, `tailLines`, `lines`) is synchronous, so a card can render on any
 * frame without waiting on disk. Past `maxMemoryLines` the oldest lines move to a temp file
 * through a serialized write queue; `readFull()` awaits that queue before reading back.
 */

export interface OutputAccumulatorOptions {
  /** Complete lines kept in memory; older lines spill to disk. Default 2000. */
  readonly maxMemoryLines?: number;
  /** Explicit spill path (tests); otherwise a process-unique file under the OS temp dir. */
  readonly spillPath?: string;
}

let spillCounter = 0;

export class OutputAccumulator {
  private readonly maxMemoryLines: number;
  private readonly spillPathValue: string;
  private readonly listeners = new Set<() => void>();

  private memoryLines: string[] = [];
  private partial = "";
  private spilledLineCount = 0;
  private exactRaw = "";
  private endedWithNewline = false;
  private fileActive = false;
  private writeChain: Promise<void> = Promise.resolve();
  private spillError: Error | undefined;
  private disposed = false;

  constructor(options: OutputAccumulatorOptions = {}) {
    this.maxMemoryLines = Math.max(1, options.maxMemoryLines ?? 2_000);
    this.spillPathValue =
      options.spillPath ?? join(tmpdir(), `codex-tui-output-${String(process.pid)}-${String(spillCounter++)}.log`);
  }

  get spilled(): boolean {
    return this.spilledLineCount > 0;
  }

  get spillPath(): string {
    return this.spillPathValue;
  }

  /** Total display lines, including the in-progress last line. */
  get lineCount(): number {
    return this.spilledLineCount + this.memoryLines.length + (this.partial === "" ? 0 : 1);
  }

  append(delta: string): void {
    if (delta.length === 0 || this.disposed) return;

    this.exactRaw += delta;
    this.endedWithNewline = delta.endsWith("\n");
    const combined = this.partial + delta;
    const segments = combined.split("\n");
    this.partial = segments.pop() ?? "";

    for (const segment of segments) this.memoryLines.push(stripCarriageReturn(segment));
    this.spillOverflow();
    this.notify();
  }

  /** Replaces the whole buffer with the authoritative payload from `item/completed`. */
  reset(text: string): void {
    if (this.disposed) return;
    this.memoryLines = [];
    this.partial = "";
    this.spilledLineCount = 0;
    this.exactRaw = "";
    this.endedWithNewline = false;
    if (this.fileActive) this.enqueue(() => writeFile(this.spillPathValue, "", "utf8"));
    if (text.length > 0) this.append(text);
  }

  /** Display lines currently available synchronously (the memory tail). */
  lines(): readonly string[] {
    if (this.partial === "") return this.memoryLines;
    return [...this.memoryLines, this.partial];
  }

  tailLines(count: number): readonly string[] {
    const lines = this.lines();
    if (count <= 0) return [];
    return count >= lines.length ? lines : lines.slice(lines.length - count);
  }

  /**
   * Best-effort synchronous raw text. When the buffer has spilled this is the memory tail
   * only; callers that need the full source use `readFull()`/`readLines()`.
   */
  rawText(): string {
    if (!this.spilled) return this.exactRaw;
    const tail = this.memoryLines.join("\n");
    if (this.partial === "") return tail;
    return tail === "" ? this.partial : `${tail}\n${this.partial}`;
  }

  async readLines(): Promise<readonly string[]> {
    await this.flush();
    if (!this.spilled) return [...this.lines()];

    const spilled = await this.readSpilledText();
    const lines = spilled === "" ? [] : spilled.replace(/\n$/, "").split("\n");
    return [...lines, ...this.memoryLines, ...(this.partial === "" ? [] : [this.partial])];
  }

  async readFull(): Promise<string> {
    await this.flush();
    if (!this.spilled) return this.exactRaw;

    const spilled = await this.readSpilledText();
    let text = spilled;
    if (this.memoryLines.length > 0) {
      text += this.memoryLines.join("\n");
      if (this.partial !== "") text += `\n${this.partial}`;
    } else if (this.partial !== "") {
      text += this.partial;
    }
    if (this.endedWithNewline) text += "\n";
    return text;
  }

  /** Waits for every queued spill write to hit disk. */
  async flush(): Promise<void> {
    await this.writeChain;
    if (this.spillError !== undefined) throw this.spillError;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Flushes and deletes the temp file; safe to call more than once. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.writeChain;
    } catch {
      // Disposal must not throw; the file is best-effort cleanup.
    }
    if (this.fileActive) {
      try {
        await unlink(this.spillPathValue);
      } catch {
        // Already gone or never created.
      }
      this.fileActive = false;
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private spillOverflow(): void {
    const overflow = this.memoryLines.length - this.maxMemoryLines;
    if (overflow <= 0) return;

    const moved = this.memoryLines.splice(0, overflow);
    this.spilledLineCount += moved.length;
    const chunk = `${moved.join("\n")}\n`;
    // Once anything spilled, the exact full raw string is no longer kept in memory.
    this.exactRaw = "";
    const firstWrite = !this.fileActive;
    this.fileActive = true;
    this.enqueue(async () => {
      if (firstWrite) await writeFile(this.spillPathValue, chunk, "utf8");
      else await appendFile(this.spillPathValue, chunk, "utf8");
    });
  }

  private enqueue(operation: () => Promise<void>): void {
    this.writeChain = this.writeChain.then(operation).catch((error: unknown) => {
      this.spillError ??= error instanceof Error ? error : new Error(String(error));
    });
  }

  private async readSpilledText(): Promise<string> {
    try {
      return await readFile(this.spillPathValue, "utf8");
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return "";
      throw error;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A subscriber throwing must not break the streaming path.
      }
    }
  }
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** `12 B` / `1.2 KB` / `1.5 MB`, for the copy toast. */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}