import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Readable } from "node:stream";

import { type Clock, systemClock } from "../clock.js";
import { APP_SERVER_LOG_PREFIX, LogSink } from "./log-file.js";

/**
 * Owns the one dedicated `codex app-server` child of a TUI instance.
 *
 * Measured facts this module is built around (codex-cli 0.180.0, see the protocol notes):
 * - `detached: true` makes the child a process-group leader, which it needs because it
 *   spawns its own children (e.g. `git ls-remote` for the plugin marketplace).
 * - Signalling the direct pid orphans those grandchildren; only `process.kill(-pid, …)`
 *   reaps the group.
 * - Closing stdin is the clean shutdown (exit code 0 in ~19ms); SIGTERM/SIGKILL are for a
 *   wedged child.
 *
 * Termination order, per `docs/spec/lifecycle-and-resume.md` §2.2: stop accepting work →
 * (caller restores the terminal first) → stdin EOF (2s) → group SIGTERM (1s) → group
 * SIGKILL (1s).
 */

export type StopEscalation = "stdin-eof" | "sigterm" | "sigkill" | "already-exited";

export interface SupervisorExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** False when the child exited without `stop()` having been called. */
  readonly expected: boolean;
}

export interface StopResult extends SupervisorExit {
  readonly escalation: StopEscalation;
  readonly elapsedMs: number;
}

export interface AppServerSupervisorOptions {
  codexBin: string;
  cwd: string;
  /** `$CODEX_HOME/tui-logs`. */
  logsDir: string;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  retainLogs?: number;
  /** Grace for stdin-EOF shutdown, default 2000ms. */
  gracefulExitMs?: number;
  /** Grace after group SIGTERM, default 1000ms. */
  sigtermGraceMs?: number;
  /** Grace after group SIGKILL before giving up waiting, default 1000ms. */
  sigkillGraceMs?: number;
}

const STDERR_TAIL_LIMIT = 4_096;

/** Pids whose process group must be reaped if this process dies abruptly. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // `exit` handlers run synchronously, so this is the last chance to avoid orphans.
  process.on("exit", () => {
    killTrackedGroupsSync();
  });
}

/** Synchronously SIGKILLs every tracked group. Used by the `process.on("exit")` fallback. */
export function killTrackedGroupsSync(): void {
  for (const pid of liveGroups) signalGroupSync(pid, "SIGKILL");
}

/** Whether any member of the process group still exists. */
function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroupSync(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // The group is already gone, or the child is not a group leader (platform quirk).
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Nothing left to signal.
  }
}

export class AppServerSupervisor {
  readonly pid: number | undefined;
  readonly logPath: string;
  readonly stdout: Readable;
  readonly stderr: Readable;

  private readonly child: ChildProcess;
  private readonly log: LogSink;
  private readonly clock: Clock;
  private readonly gracefulExitMs: number;
  private readonly sigtermGraceMs: number;
  private readonly sigkillGraceMs: number;
  private readonly exitListeners = new Set<(exit: SupervisorExit) => void>();
  private readonly writeErrorListeners = new Set<(error: Error) => void>();
  private readonly exitWaiters = new Set<() => void>();
  private exitInfo: SupervisorExit | undefined;
  private expected = false;
  private stderrBuffer = "";
  private stopPromise: Promise<StopResult> | undefined;

  private constructor(child: ChildProcess, log: LogSink, options: Required<Pick<AppServerSupervisorOptions, "gracefulExitMs" | "sigtermGraceMs" | "sigkillGraceMs">> & { clock: Clock }) {
    this.child = child;
    this.log = log;
    this.clock = options.clock;
    this.gracefulExitMs = options.gracefulExitMs;
    this.sigtermGraceMs = options.sigtermGraceMs;
    this.sigkillGraceMs = options.sigkillGraceMs;
    this.pid = child.pid;
    this.logPath = log.path;
    this.stdout = child.stdout as Readable;
    this.stderr = child.stderr as Readable;
    this.stdout.setEncoding("utf8");
    this.stderr.setEncoding("utf8");
    this.attach();
  }

  static async spawn(options: AppServerSupervisorOptions): Promise<AppServerSupervisor> {
    const clock = options.clock ?? systemClock;
    const log = await LogSink.create({
      dir: options.logsDir,
      prefix: APP_SERVER_LOG_PREFIX,
      ...(options.retainLogs === undefined ? {} : { retain: options.retainLogs }),
      clock,
    });

    const child = spawn(options.codexBin, ["app-server"], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = (): void => {
          child.off("error", onError);
          resolve();
        };
        const onError = (error: Error): void => {
          child.off("spawn", onSpawn);
          reject(error);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log.write(`# spawn failed for ${options.codexBin}: ${detail}\n`);
      await log.close();
      throw new Error(`无法启动 ${options.codexBin} app-server: ${detail}`);
    }

    const supervisor = new AppServerSupervisor(child, log, {
      clock,
      gracefulExitMs: options.gracefulExitMs ?? 2_000,
      sigtermGraceMs: options.sigtermGraceMs ?? 1_000,
      sigkillGraceMs: options.sigkillGraceMs ?? 1_000,
    });

    log.write(
      `# spawn ${options.codexBin} app-server pid=${String(child.pid)} cwd=${options.cwd} at ${new Date(clock.now()).toISOString()}\n`,
    );

    if (child.pid !== undefined) {
      liveGroups.add(child.pid);
      installExitHook();
    }
    return supervisor;
  }

  /** Queues one protocol frame for the child's stdin. */
  write(line: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.log.write(`# dropped frame (stdin closed): ${truncateForLog(line)}\n`);
      return;
    }
    stdin.write(line, (error) => {
      if (!error) return;
      this.log.write(`# stdin write failed: ${error.message}\n`);
      this.reportWriteError(error);
    });
  }

  /** Immediate process-group SIGKILL for the reconnect path (spec §2: no graceful wait). */
  kill(): void {
    if (this.pid === undefined) return;
    this.log.write("# immediate SIGKILL requested (process group)\n");
    signalGroupSync(this.pid, "SIGKILL");
  }

  /** Reports asynchronous stdin write failures (`EPIPE`, `ERR_STREAM_DESTROYED`, …). */
  onWriteError(listener: (error: Error) => void): () => void {
    this.writeErrorListeners.add(listener);
    return () => this.writeErrorListeners.delete(listener);
  }

  /** Appends a diagnostic line (e.g. tolerated non-JSON stdout) to the backend log. */
  logLine(text: string): void {
    this.log.write(text.endsWith("\n") ? text : `${text}\n`);
  }

  /** Last few KB the child wrote to stderr; used to explain startup failures. */
  stderrTail(): string {
    return this.stderrBuffer;
  }

  onExit(listener: (exit: SupervisorExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /**
   * Runs the full shutdown ladder. Idempotent: a second call reports `already-exited`
   * with the recorded exit details.
   */
  async stop(): Promise<StopResult> {
    if (this.exitInfo) {
      await this.reapGroup();
      return { ...this.exitInfo, escalation: "already-exited", elapsedMs: 0 };
    }
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.runStop();
    return this.stopPromise;
  }

  private async runStop(): Promise<StopResult> {
    const startedAt = this.clock.now();
    this.expected = true;
    this.log.write(`# stop requested at ${new Date(startedAt).toISOString()}\n`);

    const finish = async (escalation: StopEscalation): Promise<StopResult> => {
      const exit = this.exitInfo ?? { code: null, signal: null, expected: true };
      const result: StopResult = { ...exit, escalation, elapsedMs: this.clock.now() - startedAt };
      this.log.write(`# stop completed: ${escalation} after ${result.elapsedMs}ms (code=${String(exit.code)} signal=${String(exit.signal)})\n`);
      await this.log.close();
      return result;
    };

    // 1. Close stdin — the child's clean shutdown path.
    if (this.child.stdin && !this.child.stdin.destroyed) {
      try {
        this.child.stdin.end();
      } catch {
        // Already closed.
      }
    }
    if (await this.waitForExit(this.gracefulExitMs)) {
      // Even a clean stdin-EOF exit leaves grandchildren behind (measured: `git ls-remote`
      // survives its app-server parent), so the group is reaped on this path too.
      await this.reapGroup();
      return finish("stdin-eof");
    }

    // 2. Group SIGTERM.
    if (this.pid !== undefined) signalGroupSync(this.pid, "SIGTERM");
    this.log.write("# escalated to SIGTERM (process group)\n");
    if (await this.waitForExit(this.sigtermGraceMs)) return finish("sigterm");

    // 3. Group SIGKILL, then stop blocking: a zombie must not keep the TUI alive.
    if (this.pid !== undefined) signalGroupSync(this.pid, "SIGKILL");
    this.log.write("# escalated to SIGKILL (process group)\n");
    await this.waitForExit(this.sigkillGraceMs);
    await this.reapGroup();
    return finish("sigkill");
  }

  /**
   * Signals any process-group member that outlived the direct child. The child is already
   * gone here, so this cannot affect our own shutdown; it only prevents orphans.
   */
  private async reapGroup(): Promise<void> {
    const pid = this.pid;
    if (pid === undefined || !isGroupAlive(pid)) return;

    this.log.write("# reaping process-group members that outlived the child\n");
    signalGroupSync(pid, "SIGTERM");
    const sigtermDeadline = Date.now() + Math.min(this.sigtermGraceMs, 500);
    while (Date.now() < sigtermDeadline) {
      if (!isGroupAlive(pid)) return;
      await sleep(20);
    }

    signalGroupSync(pid, "SIGKILL");
    const sigkillDeadline = Date.now() + Math.min(this.sigkillGraceMs, 500);
    while (Date.now() < sigkillDeadline) {
      if (!isGroupAlive(pid)) return;
      await sleep(20);
    }
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.exitInfo) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.exitWaiters.delete(waiter);
        resolve(false);
      }, ms);
      const waiter = (): void => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.add(waiter);
    });
  }

  private attach(): void {
    this.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-STDERR_TAIL_LIMIT);
      this.log.write(chunk);
    });
    this.stderr.on("error", () => {});

    this.child.stdin?.on("error", (error: Error) => {
      this.log.write(`# stdin stream error: ${error.message}\n`);
      this.reportWriteError(error);
    });
    this.stdout.on("error", (error: Error) => {
      this.log.write(`# stdout stream error: ${error.message}\n`);
    });
    this.child.on("error", (error: Error) => {
      this.log.write(`# child process error: ${error.message}\n`);
    });

    this.child.on("exit", (code, signal) => {
      const info: SupervisorExit = { code, signal, expected: this.expected };
      this.exitInfo = info;
      if (this.pid !== undefined) liveGroups.delete(this.pid);
      for (const waiter of [...this.exitWaiters]) waiter();
      this.exitWaiters.clear();
      this.log.write(`# child exited code=${String(code)} signal=${String(signal)} expected=${String(info.expected)}\n`);
      void this.log.flush();
      for (const listener of [...this.exitListeners]) {
        try {
          listener(info);
        } catch {
          // A listener throwing must not break process teardown.
        }
      }
    });
  }

  private reportWriteError(error: Error): void {
    for (const listener of [...this.writeErrorListeners]) {
      try {
        listener(error);
      } catch {
        // A listener throwing must not break process teardown.
      }
    }
  }
}

function truncateForLog(line: string, max = 200): string {
  const trimmed = line.replace(/\n$/, "");
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}
