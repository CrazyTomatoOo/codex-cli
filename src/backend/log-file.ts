import { mkdir, open, readdir, stat, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { type Clock, systemClock } from "../clock.js";

/**
 * Rolling on-disk log for one backend process.
 *
 * `codex app-server` writes diagnostics and non-JSON stdout noise to stderr. That stream
 * must be drained continuously (a full pipe buffer freezes the child) but must never be
 * painted over the TUI, so it lands in `$CODEX_HOME/tui-logs/app-server-<timestamp>.log`
 * and only the newest 20 files are kept.
 */

export const APP_SERVER_LOG_PREFIX = "app-server";
export const RETAINED_LOG_FILES = 20;

/** Deletes all but the newest `retain` `prefix-*.log` files; returns the removed names. */
export async function pruneLogs(dir: string, retain = RETAINED_LOG_FILES, prefix = APP_SERVER_LOG_PREFIX): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }

  const candidates: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!name.startsWith(`${prefix}-`) || !name.endsWith(".log")) continue;
    try {
      const info = await stat(join(dir, name));
      if (!info.isFile()) continue;
      candidates.push({ name, mtimeMs: info.mtimeMs });
    } catch {
      // The file vanished between readdir and stat; nothing to prune.
    }
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  const doomed = candidates.slice(0, Math.max(0, candidates.length - retain));

  const removed: string[] = [];
  for (const entry of doomed) {
    try {
      await unlink(join(dir, entry.name));
      removed.push(entry.name);
    } catch {
      // Already gone; keep going.
    }
  }
  return removed;
}

export interface LogSinkOptions {
  dir: string;
  prefix?: string;
  /** Files kept in `dir` after this sink has created its own file. */
  retain?: number;
  clock?: Clock;
  /** Overrides the generated file name (tests). */
  fileName?: string;
}

/** Appends to one log file. Writes are serialized, ordered, and never throw. */
export class LogSink {
  readonly path: string;
  private readonly handle: FileHandle;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(path: string, handle: FileHandle) {
    this.path = path;
    this.handle = handle;
  }

  static async create(options: LogSinkOptions): Promise<LogSink> {
    const clock = options.clock ?? systemClock;
    const prefix = options.prefix ?? APP_SERVER_LOG_PREFIX;
    const retain = options.retain ?? RETAINED_LOG_FILES;

    await mkdir(options.dir, { recursive: true });
    const name = options.fileName ?? `${prefix}-${timestampForFileName(clock.now())}.log`;
    const path = join(options.dir, name);
    const handle = await open(path, "a");
    // Prune *after* this file exists so the directory never holds more than `retain` logs.
    await pruneLogs(options.dir, retain, prefix);
    return new LogSink(path, handle);
  }

  /** Queues text for appending. A logging failure must never disturb the UI. */
  write(text: string): void {
    if (this.closed || text.length === 0) return;
    this.queue = this.queue
      .then(() => this.handle.write(text))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** Resolves once every write queued so far has been handed to the OS. */
  async flush(): Promise<void> {
    await this.queue;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flush();
    try {
      await this.handle.close();
    } catch {
      // Closing a log must never throw on shutdown.
    }
  }
}

function timestampForFileName(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}