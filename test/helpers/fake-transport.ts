import { PassThrough } from "node:stream";

import type { BackendTransport } from "../../src/backend/codex-backend.js";
import type { SupervisorExit } from "../../src/backend/process-supervisor.js";

/**
 * In-memory transport: records outbound frames, replays scripted server frames
 * synchronously, and tracks shutdown calls. Lets protocol-level tests run without a child
 * process while still exercising the real `CodexBackend` + `RpcClient` + framing stack.
 */
export class FakeTransport implements BackendTransport {
  readonly stdout = new PassThrough();
  readonly writes: string[] = [];
  readonly logLines: string[] = [];
  readonly logPath = "/tmp/fake-codex/app-server-fake.log";

  stopCalls = 0;
  killCalls = 0;
  stopResult: unknown = { escalation: "stdin-eof", code: 0, signal: null, elapsedMs: 0 };
  stderr = "";
  /** Optional scripted responder, invoked with every outbound frame (tests, fake app-server). */
  writeHandler: ((line: string, transport: FakeTransport) => void) | undefined;

  private readonly exitListeners = new Set<(exit: SupervisorExit) => void>();
  private readonly writeErrorListeners = new Set<(error: Error) => void>();

  write(line: string): void {
    this.writes.push(line);
    this.writeHandler?.(line, this);
  }

  stop(): Promise<unknown> {
    this.stopCalls += 1;
    return Promise.resolve(this.stopResult);
  }

  /** Immediate process-group kill used by the reconnect cleanup (spec §2). */
  kill(): void {
    this.killCalls += 1;
  }

  onWriteError(listener: (error: Error) => void): () => void {
    this.writeErrorListeners.add(listener);
    return () => this.writeErrorListeners.delete(listener);
  }

  onExit(listener: (exit: SupervisorExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  logLine(text: string): void {
    this.logLines.push(text.replace(/\n$/, ""));
  }

  stderrTail(): string {
    return this.stderr;
  }

  /** Delivers one server frame synchronously to the backend. */
  server(frame: unknown): void {
    this.stdout.emit("data", `${JSON.stringify(frame)}\n`);
  }

  /** Delivers a raw chunk (halved lines, non-JSON noise, …). */
  raw(chunk: string): void {
    this.stdout.emit("data", chunk);
  }

  emitExit(exit: SupervisorExit): void {
    for (const listener of [...this.exitListeners]) listener(exit);
  }

  /** Simulates an asynchronous stdin write failure (`EPIPE`). */
  emitWriteError(error: Error): void {
    for (const listener of [...this.writeErrorListeners]) listener(error);
  }

  /** Simulates the child closing its stdout (`end`). */
  emitStdoutEnd(): void {
    this.stdout.end();
  }

  /** Simulates a stdout stream error. */
  emitStdoutError(error: Error): void {
    this.stdout.emit("error", error);
  }

  frames(): Record<string, unknown>[] {
    return this.writes.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  lastFrame(): Record<string, unknown> | undefined {
    return this.frames().at(-1);
  }
}
