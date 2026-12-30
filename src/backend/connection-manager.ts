import type { Clock, TimerId } from "../clock.js";
import { systemClock } from "../clock.js";
import type { RequestId } from "../protocol/framing.js";
import type {
  BackendClient,
  BackendEvent,
  BackendEventListener,
  StartTurnInput,
  SteerTurnInput,
  ThreadStartInfo,
  ThreadSwitchOptions,
} from "./backend.js";
import { ConnectionLostError } from "./backend.js";
import { CodexBackend, type BackendTransport, type CodexBackendOptions } from "./codex-backend.js";

/**
 * Connection state machine for the dedicated `codex app-server` child
 * (`docs/spec/reconnect-and-retry.md`).
 *
 * Responsibilities:
 * - own the transport/backend pair for the current `connectionEpoch`;
 * - detect a lost connection immediately (child exit, stdout end/error, stdin write failure)
 *   and a wedged child via a cheap read-only heartbeat (two consecutive ping timeouts);
 * - reconnect on `1,2,4,8,16s`, at most 5 automatic attempts, then settle in `offline-error`;
 * - offer "retry now" during backoff (debounced while a spawn/handshake is in flight),
 *   "stop reconnecting", and manual reconnect after the breaker trips;
 * - reject every pending client request the moment the connection is lost;
 * - ignore late traffic and late exits from an older epoch (a new epoch has its own RPC
 *   client with its own pending map, and the old transport listeners are detached).
 *
 * It implements `BackendClient` by delegating to the current epoch's backend, so the UI is
 * unaware that the process behind it was replaced.
 */

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline-error";
export type ReconnectPhase = "waiting" | "spawning" | "handshaking" | "restoring";

export interface ConnectionStatus {
  readonly state: ConnectionState;
  readonly epoch: number;
  /** 1-based number of the attempt being awaited/run; 0 while connected. */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly phase?: ReconnectPhase;
  /** Absolute clock time of the next automatic attempt while `phase === "waiting"`. */
  readonly retryAtMs?: number;
  readonly retryDelayMs?: number;
  readonly lastError?: string;
  /** Why the breaker is open: automatic exhaustion vs. the user's "停止重连". */
  readonly offlineReason?: "exhausted" | "stopped";
}

export interface ConnectionTransport extends BackendTransport {
  /** Immediate process-group SIGKILL for the disconnect path (spec §2). */
  kill?(): void;
  /** Reports asynchronous stdin write failures (`EPIPE`, `ERR_STREAM_DESTROYED`, …). */
  onWriteError?(listener: (error: Error) => void): () => void;
}

/** What the app needs to perform the post-reconnect session restore + reconciliation (§3). */
export interface RestoreContext {
  readonly backend: BackendClient;
  readonly epoch: number;
  readonly previousThreadId: string | null;
}

export type RestoreHandler = (context: RestoreContext) => Promise<void>;

export type ConnectionEvent =
  | { readonly type: "state"; readonly status: ConnectionStatus; readonly previous: ConnectionState }
  | { readonly type: "reconnected"; readonly epoch: number };

/** The surface the app injects; implemented by the manager and by test doubles. */
export interface ConnectionControl {
  readonly connectionState: ConnectionState;
  readonly connectionEpoch: number;
  readonly connectionStatus: ConnectionStatus;
  onConnectionEvent(listener: (event: ConnectionEvent) => void): () => void;
  /** "立即重试" / manual reconnect: ignored while a spawn or handshake is in flight. */
  reconnectNow(): void;
  /** "停止重连": cancel automatic retries and settle in offline-error. */
  stopReconnecting(): void;
  setRestoreHandler(handler: RestoreHandler): void;
  readonly logDir?: string | undefined;
}

export interface ConnectionManagerOptions {
  /** Spawns one child/transport; the manager opens the protocol backend on it. */
  transportFactory: () => Promise<ConnectionTransport>;
  backendOptions: Omit<CodexBackendOptions, "transport" | "onClosed">;
  clock?: Clock;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** Automatic backoff schedule; the default is `[1000, 2000, 4000, 8000, 16000]`. */
  retryDelaysMs?: readonly number[];
  maxAttempts?: number;
  /** `$CODEX_HOME/tui-logs`, shown by the offline banner. */
  logDir?: string;
  logger?: (line: string) => void;
}

const DEFAULT_RETRY_DELAYS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const DEFAULT_MAX_ATTEMPTS = 5;

export class ConnectionManager implements BackendClient, ConnectionControl {
  private readonly options: ConnectionManagerOptions;
  private readonly clock: Clock;
  private readonly delays: readonly number[];
  private readonly maxAttempts: number;
  private readonly listeners = new Set<BackendEventListener>();
  private readonly connectionListeners = new Set<(event: ConnectionEvent) => void>();

  private currentState: ConnectionState = "connecting";
  private currentEpoch = 0;
  private currentAttempt = 0;
  private phase: ReconnectPhase | undefined;
  private retryAtMs: number | undefined;
  private lastError: string | undefined;
  private offlineReason: "exhausted" | "stopped" | undefined;

  private backend: CodexBackend | undefined;
  private transport: ConnectionTransport | undefined;
  private detachCurrent: (() => void) | undefined;
  private unsubscribeBackend: (() => void) | undefined;

  private attemptTransport: ConnectionTransport | undefined;
  private attemptBackend: CodexBackend | undefined;
  private attemptInFlight = false;
  private attemptToken = 0;
  private retryIndex = 0;
  private retryTimer: TimerId | undefined;
  private heartbeatTimer: TimerId | undefined;
  private pingInFlight = false;
  private consecutivePingTimeouts = 0;
  private restoreHandler: RestoreHandler | undefined;
  private threadId: string | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;

  private constructor(options: ConnectionManagerOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** Opens the first connection (spawn → initialize) and returns the ready manager. */
  static async open(options: ConnectionManagerOptions): Promise<ConnectionManager> {
    const manager = new ConnectionManager(options);
    await manager.start();
    return manager;
  }

  get state(): ConnectionState {
    return this.currentState;
  }

  get connectionState(): ConnectionState {
    return this.currentState;
  }

  get connectionEpoch(): number {
    return this.currentEpoch;
  }

  get connectionStatus(): ConnectionStatus {
    const status: ConnectionStatus = {
      state: this.currentState,
      epoch: this.currentEpoch,
      attempt: this.currentAttempt,
      maxAttempts: this.maxAttempts,
      ...(this.phase === undefined ? {} : { phase: this.phase }),
      ...(this.retryAtMs === undefined ? {} : { retryAtMs: this.retryAtMs }),
      ...(this.retryAtMs === undefined ? {} : { retryDelayMs: this.describeDelay() }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
      ...(this.offlineReason === undefined ? {} : { offlineReason: this.offlineReason }),
    };
    return status;
  }

  get status(): ConnectionStatus {
    return this.connectionStatus;
  }

  get logPath(): string | undefined {
    return this.transport?.logPath;
  }

  get logDir(): string | undefined {
    return this.options.logDir;
  }

  setRestoreHandler(handler: RestoreHandler): void {
    this.restoreHandler = handler;
  }

  onConnectionEvent(listener: (event: ConnectionEvent) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  onEvent(listener: BackendEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Spawns the first child, completes the handshake and starts the heartbeat. */
  async start(): Promise<void> {
    this.currentEpoch = 1;
    this.emitState("connecting");
    const transport = await this.options.transportFactory();
    let backend: CodexBackend;
    try {
      backend = await this.openBackend(transport, 1);
    } catch (error) {
      await this.abortTransport(transport);
      throw error;
    }
    this.install(transport, backend, 1);
  }

  // ── BackendClient delegation ───────────────────────────────────────────────

  async startThread(): Promise<ThreadStartInfo> {
    const info = await this.requireBackend().startThread();
    this.threadId = info.threadId;
    return info;
  }

  async resumeThread(threadId: string, options: ThreadSwitchOptions = {}): Promise<ThreadStartInfo> {
    const info = await this.requireBackend().resumeThread(threadId, options);
    this.threadId = info.threadId;
    return info;
  }

  async forkThread(threadId: string, options: ThreadSwitchOptions = {}): Promise<ThreadStartInfo> {
    const info = await this.requireBackend().forkThread(threadId, options);
    this.threadId = info.threadId;
    return info;
  }

  startTurn(input: StartTurnInput): Promise<{ turnId: string }> {
    return this.requireBackend().startTurn(input);
  }

  steerTurn(input: SteerTurnInput): Promise<{ turnId: string }> {
    return this.requireBackend().steerTurn(input);
  }

  interruptTurn(turnId: string): Promise<void> {
    return this.requireBackend().interruptTurn(turnId);
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const backend = this.backend;
    if (backend === undefined || this.currentState !== "connected") {
      return Promise.reject(this.lostError());
    }
    return backend.request<T>(method, params);
  }

  answerServerRequest(requestId: RequestId, result: unknown): void {
    this.backend?.answerServerRequest(requestId, result);
  }

  abandonServerRequest(requestId: RequestId): void {
    this.backend?.abandonServerRequest(requestId);
  }

  log(message: string): void {
    if (this.backend !== undefined) this.backend.log(message);
    else this.options.logger?.(message);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.attemptToken += 1;
    this.attemptInFlight = false;
    this.clearRetryTimer();
    this.stopHeartbeat();

    const backend = this.backend;
    const transport = this.transport;
    this.backend = undefined;
    this.transport = undefined;
    this.detachCurrent?.();
    this.detachCurrent = undefined;
    this.unsubscribeBackend?.();
    this.unsubscribeBackend = undefined;

    this.shutdownPromise = (async () => {
      if (backend !== undefined) {
        try {
          await backend.shutdown();
          return;
        } catch {
          // Fall through to the transport stop below.
        }
      }
      if (transport !== undefined) {
        try {
          await transport.stop();
        } catch {
          // Shutdown is best effort; the supervisor's exit hook is the last line of defence.
        }
      }
    })();
    return this.shutdownPromise;
  }

  // ── reconnect controls ─────────────────────────────────────────────────────

  reconnectNow(): void {
    if (this.shuttingDown || this.currentState === "connecting") return;

    if (this.currentState === "offline-error") {
      // Manual reconnect: reset to attempt 1 and start immediately (no 1s sleep).
      this.retryIndex = 0;
      this.lastError = undefined;
      this.offlineReason = undefined;
      this.currentState = "reconnecting";
      this.currentAttempt = 1;
      this.phase = "waiting";
      this.emitState("offline-error");
      void this.runAttempt();
      return;
    }

    // Debounce: ignored while a spawn/handshake/restore is in flight, so two children can
    // never run at once.
    if (this.currentState !== "reconnecting" || this.phase !== "waiting" || this.attemptInFlight) return;
    this.clearRetryTimer();
    void this.runAttempt();
  }

  stopReconnecting(): void {
    if (this.shuttingDown || this.currentState !== "reconnecting") return;
    this.cancelAttempt();
    this.enterOffline(this.lastError ?? "已停止自动重连");
  }

  // ── connection lifecycle ───────────────────────────────────────────────────

  private async runAttempt(): Promise<void> {
    if (this.shuttingDown || this.currentState === "offline-error" || this.attemptInFlight) return;
    this.attemptInFlight = true;
    const token = ++this.attemptToken;
    this.clearRetryTimer();
    this.phase = "spawning";
    this.currentAttempt = this.retryIndex + 1;
    this.currentEpoch += 1;
    const epoch = this.currentEpoch;
    this.emitState("reconnecting");

    let failure: ((error: Error) => void) | undefined;
    const attemptFailure = new Promise<never>((_, reject) => {
      failure = reject;
    });
    let transport: ConnectionTransport | undefined;
    let backend: CodexBackend | undefined;
    let detach: (() => void) | undefined;

    try {
      transport = await this.options.transportFactory();
      if (this.cancelled(token)) {
        await this.abortTransport(transport);
        return;
      }
      this.attemptTransport = transport;
      detach = this.watchTransport(transport, token, (reason) => failure?.(reason));

      this.phase = "handshaking";
      this.emitState("reconnecting");
      const opening = this.openBackend(transport, epoch, token, (reason) => failure?.(reason));
      backend = await Promise.race([opening, attemptFailure]);
      const adopted = backend;
      // A cancelled/failed attempt may still resolve its open promise later; drop only a
      // backend that was not adopted (never the one we just connected).
      void opening
        .then((late) => {
          if (late !== adopted) late.disconnect();
        })
        .catch(() => undefined);
      if (this.cancelled(token)) {
        backend.disconnect(new ConnectionLostError("reconnect cancelled"));
        await this.abortAttempt();
        return;
      }
      this.attemptBackend = backend;

      if (this.restoreHandler !== undefined) {
        this.phase = "restoring";
        this.emitState("reconnecting");
        const restoring = this.restoreHandler({
          backend,
          epoch,
          previousThreadId: this.threadId,
        });
        await Promise.race([restoring, attemptFailure]);
        if (this.cancelled(token)) {
          await this.abortAttempt();
          return;
        }
      }

      detach?.();
      detach = undefined;
      this.attemptTransport = undefined;
      this.attemptBackend = undefined;
      this.install(transport, backend, epoch);
    } catch (error) {
      detach?.();
      await this.abortAttempt();
      if (this.cancelled(token) || this.shuttingDown) return;
      this.lastError = messageOf(error);
      this.retryIndex += 1;
      if (this.retryIndex >= this.maxAttempts) this.enterOffline(this.lastError, "exhausted");
      else this.scheduleRetry();
    } finally {
      this.attemptInFlight = false;
    }
  }

  /** Takes ownership of a freshly connected transport/backend for the current epoch. */
  private install(transport: ConnectionTransport, backend: CodexBackend, epoch: number): void {
    const previous = this.currentState;
    this.transport = transport;
    this.backend = backend;
    this.currentState = "connected";
    this.phase = undefined;
    this.retryAtMs = undefined;
    this.currentAttempt = 0;
    this.retryIndex = 0;
    this.lastError = undefined;
    this.offlineReason = undefined;
    this.detachCurrent = this.watchTransport(transport, this.attemptToken, (reason) => {
      this.handleLost(transport, reason);
    });
    this.unsubscribeBackend = backend.onEvent((event) => this.forwardBackendEvent(event));
    this.startHeartbeat();
    this.emitState(previous);
    this.emitConnection({ type: "reconnected", epoch });
  }

  private handleLost(transport: ConnectionTransport, reason: Error): void {
    if (this.shuttingDown) return;
    if (transport !== this.transport) return;
    if (this.currentState === "reconnecting" || this.currentState === "offline-error") return;
    this.beginReconnect(reason);
  }

  private beginReconnect(reason: Error): void {
    const previous = this.currentState;
    this.currentState = "reconnecting";
    this.currentAttempt = 1;
    this.retryIndex = 0;
    this.lastError = messageOf(reason);
    this.stopHeartbeat();
    this.emitState(previous);

    const backend = this.backend;
    const transport = this.transport;
    this.backend = undefined;
    this.transport = undefined;
    this.detachCurrent?.();
    this.detachCurrent = undefined;
    this.unsubscribeBackend?.();
    this.unsubscribeBackend = undefined;

    backend?.disconnect(new ConnectionLostError(this.lastError ?? "connection lost"));
    if (transport !== undefined) void this.abortTransport(transport);
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.shuttingDown || this.currentState === "offline-error") return;
    if (this.retryIndex >= this.maxAttempts) {
      this.enterOffline(this.lastError ?? "自动重连未成功", "exhausted");
      return;
    }
    const delay = this.delays[Math.min(this.retryIndex, this.delays.length - 1)] ?? 1_000;
    this.currentAttempt = this.retryIndex + 1;
    this.phase = "waiting";
    this.retryAtMs = this.clock.now() + delay;
    this.clearRetryTimer();
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = undefined;
      this.retryAtMs = undefined;
      void this.runAttempt();
    }, delay);
    this.emitState("reconnecting");
  }

  private enterOffline(reason: string, kind: "exhausted" | "stopped" = "stopped"): void {
    if (this.shuttingDown) return;
    this.clearRetryTimer();
    this.cancelAttempt();
    this.stopHeartbeat();
    this.lastError = reason;
    this.offlineReason = kind;
    this.phase = undefined;
    this.retryAtMs = undefined;
    this.currentAttempt = this.maxAttempts;
    const previous = this.currentState;
    this.currentState = "offline-error";
    this.emitState(previous);
  }

  private cancelAttempt(): void {
    this.attemptToken += 1;
    this.clearRetryTimer();
    const backend = this.attemptBackend;
    const transport = this.attemptTransport;
    this.attemptBackend = undefined;
    this.attemptTransport = undefined;
    this.attemptInFlight = false;
    backend?.disconnect(new ConnectionLostError("reconnect cancelled"));
    if (transport !== undefined) void this.abortTransport(transport);
  }

  private async abortAttempt(): Promise<void> {
    this.attemptInFlight = false;
    const backend = this.attemptBackend;
    const transport = this.attemptTransport;
    this.attemptBackend = undefined;
    this.attemptTransport = undefined;
    backend?.disconnect(new ConnectionLostError("reconnect attempt failed"));
    if (transport !== undefined) await this.abortTransport(transport);
  }

  private async abortTransport(transport: ConnectionTransport): Promise<void> {
    if (transport.kill !== undefined) {
      try {
        transport.kill();
      } catch {
        // The group may already be gone.
      }
    }
    try {
      await transport.stop();
    } catch {
      // Cleanup is best effort.
    }
  }

  private cancelled(token: number): boolean {
    return this.shuttingDown || token !== this.attemptToken || this.currentState === "offline-error";
  }

  // ── heartbeat (§1.3) ───────────────────────────────────────────────────────

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.consecutivePingTimeouts = 0;
    this.pingInFlight = false;
    this.heartbeatTimer = this.clock.setInterval(() => {
      void this.ping();
    }, this.options.heartbeatIntervalMs ?? 15_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      this.clock.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.pingInFlight = false;
    this.consecutivePingTimeouts = 0;
  }

  /**
   * One cheap read-only ping. Liveness is judged only by this request's own response: a
   * business notification arriving while the ping hangs must not reset the counter.
   */
  private async ping(): Promise<void> {
    const backend = this.backend;
    const transport = this.transport;
    if (backend === undefined || transport === undefined || this.currentState !== "connected") return;
    if (this.pingInFlight) return;
    this.pingInFlight = true;

    const method = this.threadId === null ? "model/list" : "thread/read";
    const params = this.threadId === null ? { limit: 1 } : { threadId: this.threadId, includeTurns: false };
    const timeoutMs = this.options.heartbeatTimeoutMs ?? 8_000;
    try {
      await backend.requestWithTimeout(method, params, timeoutMs);
      this.consecutivePingTimeouts = 0;
    } catch (error) {
      if (backend !== this.backend || transport !== this.transport) return;
      if (!isTimeoutError(error)) return;
      this.consecutivePingTimeouts += 1;
      if (this.consecutivePingTimeouts >= 2) {
        this.handleLost(transport, new ConnectionLostError("heartbeat ping timed out twice (zombie child)"));
      }
    } finally {
      this.pingInFlight = false;
    }
  }

  // ── plumbing ───────────────────────────────────────────────────────────────

  private openBackend(
    transport: ConnectionTransport,
    epoch: number,
    token: number = this.attemptToken,
    onFault?: (reason: Error) => void,
  ): Promise<CodexBackend> {
    return CodexBackend.open({
      ...this.options.backendOptions,
      clock: this.options.backendOptions.clock ?? this.clock,
      transport,
      onClosed: (reason) => {
        if (transport === this.transport) this.handleLost(transport, reason);
        else if (token === this.attemptToken && this.attemptInFlight) onFault?.(reason);
      },
    });
  }

  /**
   * Subscribes to every immediate-disconnect signal for one transport. The returned detach
   * function is what makes late events from an old epoch harmless.
   */
  private watchTransport(
    transport: ConnectionTransport,
    token: number,
    onAttemptFault: (reason: Error) => void,
  ): () => void {
    const report = (reason: Error): void => {
      if (transport === this.transport) {
        this.handleLost(transport, reason);
        return;
      }
      if (token === this.attemptToken && this.attemptInFlight) onAttemptFault(reason);
    };

    const detachExit = transport.onExit((exit) => {
      const detail = exit.signal === null ? `code=${String(exit.code)}` : `signal=${exit.signal}`;
      report(new ConnectionLostError(`codex app-server exited unexpectedly (${detail})`));
    });
    const detachEnd = onStreamEnd(transport.stdout, () =>
      report(new ConnectionLostError("codex app-server stdout ended")),
    );
    const detachError = onStreamError(transport.stdout, (error) =>
      report(new ConnectionLostError(`codex app-server stdout error: ${error.message}`)),
    );
    const detachWrite = transport.onWriteError?.((error) =>
      report(new ConnectionLostError(`codex app-server stdin write failed: ${error.message}`)),
    );

    return () => {
      detachExit();
      detachEnd();
      detachError();
      detachWrite?.();
    };
  }

  private forwardBackendEvent(event: BackendEvent): void {
    // The manager owns unexpected exits (reconnect); the UI only ever sees expected ones.
    if (event.type === "backend-exited" && !event.expected) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A UI listener throwing must not break the connection lifecycle.
      }
    }
  }

  private requireBackend(): CodexBackend {
    if (this.backend === undefined || this.currentState !== "connected") throw this.lostError();
    return this.backend;
  }

  private lostError(): ConnectionLostError {
    return new ConnectionLostError(this.lastError ?? "codex app-server connection lost");
  }

  private emitState(previous: ConnectionState): void {
    const event: ConnectionEvent = { type: "state", status: this.connectionStatus, previous };
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures must not break the state machine.
      }
    }
  }

  private emitConnection(event: ConnectionEvent): void {
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures must not break the state machine.
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === undefined) return;
    this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryAtMs = undefined;
  }

  private describeDelay(): number {
    const index = Math.max(0, Math.min(this.retryIndex, this.delays.length - 1));
    return this.delays[index] ?? 0;
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && /timed out/i.test(error.message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `stdout` "end" only exists on a readable stream; guard for test doubles. */
function onStreamEnd(stream: BackendTransport["stdout"], callback: () => void): () => void {
  stream.on("end", callback);
  return () => stream.removeListener("end", callback);
}

function onStreamError(stream: BackendTransport["stdout"], callback: (error: Error) => void): () => void {
  stream.on("error", callback);
  return () => stream.removeListener("error", callback);
}
