import { type Clock, systemClock } from "../clock.js";
import {
  JsonLinesDecoder,
  type RequestId,
  encodeFrame,
  encodeNotification,
  encodeRequest as encodeRequestLine,
} from "./framing.js";
import { NO_REPLY, safeDeclineResult } from "./server-requests.js";
import type { InitializeCapabilities } from "./generated/index.js";

/**
 * Protocol-level client for the `codex app-server` stdio channel.
 *
 * Responsibilities, and the measured protocol facts they encode:
 * - Strict handshake order: `initialize` (id 0) → its response → `initialized` → business
 *   requests. Nothing else may be written before the response arrives; a business request
 *   attempted earlier is rejected locally instead of being sent.
 * - Both id spaces are independent: server requests start at 0 and collide numerically with
 *   client ids. Frames are routed by **shape**, never by id alone.
 * - Responses are parsed leniently: `result` is `unknown` and unknown top-level fields
 *   (`emittedAtMs`) or extra result fields are preserved rather than rejected.
 * - A malformed line is counted and reported, never thrown: the server sends no reply for
 *   one, so a throw here would kill the event loop with no diagnostic.
 */

export type RpcState = "idle" | "initializing" | "initialized" | "closed";

/** Error reply payload as the server sends it (`-32600`, `-32601`, `-32001`, …). */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export interface InitializeResult {
  readonly userAgent?: string;
  readonly codexHome?: string;
  readonly platformFamily?: string;
  readonly platformOs?: string;
  readonly [extra: string]: unknown;
}

export interface ServerRequest {
  readonly id: RequestId;
  readonly method: string;
  readonly params: unknown;
}

export type ServerRequestHandler = (request: ServerRequest) => unknown | Promise<unknown>;

export interface ServerNotification {
  readonly method: string;
  readonly params: unknown;
  readonly emittedAtMs?: number;
}

export interface RpcClientOptions {
  /** Writes one framed line; must already include the trailing newline. */
  write: (line: string) => void;
  clientInfo: { name: string; version: string; title?: string | null };
  clock?: Clock;
  /** Deadline for `initialize` → response. */
  handshakeTimeoutMs?: number;
  /** Deadline for a business request → response. */
  requestTimeoutMs?: number;
  /** Client-declared capabilities merged over the defaults. */
  capabilities?: Partial<InitializeCapabilities>;
  /** Called once per non-JSON stdout line with the running count. */
  onInvalidLine?: (line: string, error: string, count: number) => void;
  /** Called for well-formed JSON that is none of request/response/notification. */
  onProtocolViolation?: (message: string) => void;
  /** Called exactly once when the connection becomes unusable (never for a no-op close). */
  onClose?: (reason: Error) => void;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<Clock["setTimeout"]> | undefined;
}

export class RpcClient {
  private readonly options: RpcClientOptions;
  private readonly clock: Clock;
  private readonly decoder = new JsonLinesDecoder();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly notificationHandlers = new Set<(notification: ServerNotification) => void>();
  private readonly serverRequestHandlers = new Set<ServerRequestHandler>();
  private nextRequestId = 0;
  private invalidLines = 0;
  private currentState: RpcState = "idle";
  private closeReason: Error | undefined;

  constructor(options: RpcClientOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
  }

  get state(): RpcState {
    return this.currentState;
  }

  get invalidLineCount(): number {
    return this.invalidLines;
  }

  get pendingRequestCount(): number {
    return this.pending.size;
  }

  /** Feeds raw stdout bytes (may split or merge frames). */
  handleChunk(chunk: string): void {
    if (this.currentState === "closed") return;
    for (const line of this.decoder.push(chunk)) this.handleDecodedLine(line);
  }

  /**
   * Sends `initialize`, waits for its response, then sends the `initialized`
   * notification. Resolves only after both steps, so callers may treat resolution as
   * "business requests are now allowed".
   */
  async handshake(): Promise<InitializeResult> {
    if (this.currentState !== "idle") {
      throw new Error(`initialize already sent (rpc client is ${this.currentState})`);
    }
    this.currentState = "initializing";

    const params = {
      clientInfo: {
        name: this.options.clientInfo.name,
        title: this.options.clientInfo.title ?? null,
        version: this.options.clientInfo.version,
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        mcpServerOpenaiFormElicitation: false,
        optOutNotificationMethods: [],
        ...this.options.capabilities,
      },
    };

    const deadline = this.options.handshakeTimeoutMs ?? 10_000;
    try {
      const response = await this.sendRequest<InitializeResult>("initialize", params, {
        timeoutMs: deadline,
        timeoutMessage: `initialize handshake timed out after ${deadline}ms`,
        allowBeforeInitialized: true,
      });
      // `initialized` is protocol courtesy in 0.180.0, but every other client sends it and
      // later builds may enforce it — send it strictly after the response.
      this.write(encodeNotification("initialized"));
      this.currentState = "initialized";
      return response;
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      this.close(reason);
      throw reason;
    }
  }

  /**
   * Sends a business request. Rejects locally if the handshake has not completed — the
   * server would answer `-32600 Not initialized`, and sending would violate the ordering
   * the lifecycle spec freezes.
   */
  request<T = unknown>(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.currentState === "closed") {
      return Promise.reject(this.closeReason ?? new Error("rpc client is closed"));
    }
    if (this.currentState !== "initialized") {
      return Promise.reject(
        new Error(`cannot send "${method}" before the initialize handshake completed (rpc client is ${this.currentState})`),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
    return this.sendRequest<T>(method, params, {
      timeoutMs,
      timeoutMessage: `request "${method}" timed out after ${timeoutMs}ms`,
    });
  }

  /** Sends a client notification (`initialized` is the only one in this protocol). */
  notify(method: string, params?: unknown): void {
    if (this.currentState === "closed") return;
    this.write(encodeNotification(method, params));
  }

  onNotification(handler: (notification: ServerNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerRequest(handler: ServerRequestHandler): () => void {
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }

  onProtocolViolation(handler: (message: string) => void): () => void {
    const existing = this.options.onProtocolViolation;
    this.options.onProtocolViolation = existing
      ? (message) => {
          existing(message);
          handler(message);
        }
      : handler;
    return () => {
      this.options.onProtocolViolation = existing;
    };
  }

  /** Rejects every in-flight request and refuses further traffic. */
  close(reason?: Error): void {
    if (this.currentState === "closed") return;
    this.currentState = "closed";
    this.closeReason = reason ?? new Error("rpc client closed");
    for (const pending of this.pending.values()) {
      this.clearTimer(pending);
      pending.reject(this.closeReason);
    }
    this.pending.clear();
    this.options.onClose?.(this.closeReason);
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private sendRequest<T>(
    method: string,
    params: unknown,
    options: { timeoutMs: number; timeoutMessage: string; allowBeforeInitialized?: boolean },
  ): Promise<T> {
    if (this.currentState === "closed") {
      return Promise.reject(this.closeReason ?? new Error("rpc client is closed"));
    }
    if (!options.allowBeforeInitialized && this.currentState !== "initialized") {
      return Promise.reject(new Error(`cannot send "${method}" before the initialize handshake completed`));
    }

    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: undefined,
      };
      pending.timer = this.clock.setTimeout(() => {
        if (!this.pending.delete(String(id))) return;
        reject(new RpcError(0, options.timeoutMessage));
      }, options.timeoutMs);
      this.pending.set(String(id), pending);
      this.write(encodeRequestLine(id, method, params));
    });
  }

  private handleDecodedLine(line: { kind: "frame"; value: unknown } | { kind: "invalid"; line: string; error: string }): void {
    if (line.kind === "invalid") {
      this.invalidLines += 1;
      this.options.onInvalidLine?.(line.line, line.error, this.invalidLines);
      return;
    }
    this.route(line.value);
  }

  /**
   * Frame-shape routing. The four shapes are: response (id, no method), server request
   * (method + id), notification (method, no id) and everything else (violation).
   */
  private route(frame: unknown): void {
    if (!isRecord(frame)) {
      this.violation(`non-object JSON frame: ${describe(frame)}`);
      return;
    }
    const method = typeof frame.method === "string" ? frame.method : undefined;
    const id = isRequestId(frame.id) ? frame.id : undefined;

    if (method !== undefined && id !== undefined) {
      this.handleServerRequest({ id, method, params: frame.params });
      return;
    }
    if (method !== undefined) {
      const notification: ServerNotification = {
        method,
        params: frame.params,
        ...(typeof frame.emittedAtMs === "number" ? { emittedAtMs: frame.emittedAtMs } : {}),
      };
      for (const handler of this.notificationHandlers) handler(notification);
      return;
    }
    if (id !== undefined) {
      this.handleResponse(id, frame);
      return;
    }
    this.violation(`frame has neither method nor id: ${describe(frame)}`);
  }

  private handleResponse(id: RequestId, frame: Record<string, unknown>): void {
    const key = String(id);
    const pending = this.pending.get(key);
    if (!pending) {
      this.violation(`response for unknown request id ${key}`);
      return;
    }
    this.pending.delete(key);
    this.clearTimer(pending);

    if (frame.error !== undefined) {
      const error = frame.error;
      if (isRecord(error) && typeof error.code === "number" && typeof error.message === "string") {
        pending.reject(new RpcError(error.code, error.message, error.data));
      } else {
        pending.reject(new RpcError(-32603, `malformed error payload for ${pending.method}: ${describe(error)}`));
      }
      return;
    }
    pending.resolve(frame.result);
  }

  private handleServerRequest(request: ServerRequest): void {
    const handler = this.serverRequestHandlers.values().next().value as ServerRequestHandler | undefined;
    if (!handler) {
      this.replySafely(request, `unsupported server request: ${request.method}`);
      return;
    }

    let outcome: unknown;
    try {
      outcome = handler(request);
    } catch (error) {
      this.replySafely(request, error instanceof Error ? error.message : String(error));
      return;
    }

    if (isPromiseLike(outcome)) {
      void outcome.then(
        (value) => this.finishServerRequest(request, value),
        (error: unknown) => this.replySafely(request, error instanceof Error ? error.message : String(error)),
      );
      return;
    }
    this.finishServerRequest(request, outcome);
  }

  private finishServerRequest(request: ServerRequest, result: unknown): void {
    // A handler that settled the request out-of-band (e.g. `serverRequest/resolved` arrived
    // first) resolves with the sentinel: the request is gone, so no reply frame is written.
    if (result === NO_REPLY) return;
    this.replyWithResult(request.id, result);
  }

  private replyWithResult(id: RequestId, result: unknown): void {
    this.write(encodeFrame({ id, result: result ?? null }));
  }

  /**
   * Answers a request the handler refused or could not handle. Approvals and the other known
   * server requests get their protocol-defined negative result — an approval answered with a
   * JSON-RPC error would fail the turn. Only a method with no known negative result falls back
   * to a `null` result plus a protocol violation, which still prevents a call hanging.
   */
  private replySafely(request: ServerRequest, message: string): void {
    const fallback = safeDeclineResult(request.method);
    if (fallback !== undefined) {
      this.replyWithResult(request.id, fallback);
      return;
    }
    this.violation(`${message}: no safe result known for this method, replying with null`);
    this.replyWithResult(request.id, null);
  }

  private write(line: string): void {
    try {
      this.options.write(line);
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private clearTimer(pending: PendingRequest): void {
    if (pending.timer !== undefined) this.clock.clearTimeout(pending.timer);
    pending.timer = undefined;
  }

  private violation(message: string): void {
    this.options.onProtocolViolation?.(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value.then === "function";
}

function describe(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text.length > 120 ? `${text.slice(0, 117)}...` : text;
  } catch {
    return String(value);
  }
}
