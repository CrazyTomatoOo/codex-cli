import type { Readable } from "node:stream";

import { type Clock } from "../clock.js";
import { RpcClient, RpcError, type InitializeResult, type ServerNotification, type ServerRequest } from "../protocol/rpc-client.js";
import type { RequestId } from "../protocol/framing.js";
import {
  NO_REPLY,
  isApprovalMethod,
  parseApprovalRequest,
  safeDeclineResult,
  type ApprovalRequest,
} from "../protocol/server-requests.js";
import { asArray, asNumber, asRecord, asString, childRecord } from "../protocol/parse.js";
import type { v2 } from "../protocol/generated/index.js";
import type {
  BackendClient,
  BackendEvent,
  BackendEventListener,
  StartTurnInput,
  SteerTurnInput,
  StreamItem,
  ThreadStartInfo,
  ThreadSwitchOptions,
  TurnTerminalStatus,
  UserRequestKind,
} from "./backend.js";
import { BackendRequestError, ConnectionLostError } from "./backend.js";
import { parseFileChanges } from "./session-store.js";
import { buildUserInput } from "./user-input.js";
import { parseElicitationRequest, parseUserInputRequest } from "./user-questions.js";
import type { SupervisorExit } from "./process-supervisor.js";

/**
 * Real backend: a supervised `codex app-server` child plus the RPC client, mapped onto the
 * small domain vocabulary the UI understands (`ThreadStartInfo`, `BackendEvent`, …).
 *
 * Transport injection is the test seam: `AppServerSupervisor` satisfies `BackendTransport`
 * structurally, while tests drive a scripted in-memory transport through the same
 * `RpcClient`/framing code.
 */

export interface BackendTransport {
  readonly logPath: string;
  readonly stdout: Readable;
  write(line: string): void;
  stop(): Promise<unknown>;
  onExit(listener: (exit: SupervisorExit) => void): () => void;
  logLine(text: string): void;
  stderrTail(): string;
}

export interface CodexBackendOptions {
  transport: BackendTransport;
  /** Working directory for the Thread (the TUI's process cwd). */
  cwd: string;
  clientInfo: { name: string; version: string; title?: string | null };
  clock?: Clock;
  handshakeTimeoutMs?: number;
  /** Non-JSON stdout lines tolerated before the handshake completes (spec: >20 fails). */
  maxNonJsonLinesBeforeHandshake?: number;
  /**
   * Called once when the protocol connection becomes unusable without `shutdown()` having
   * been requested (stdin EPIPE, a stdout stream failure, an invalid-line overflow, …).
   * The reconnect state machine owns reacting to it (`reconnect-and-retry.md` §1.2).
   */
  onClosed?: (reason: Error) => void;
}

export { ConnectionLostError } from "./backend.js";

export class CodexBackend implements BackendClient {
  private readonly rpc: RpcClient;
  private readonly transport: BackendTransport;
  private readonly cwd: string;
  private readonly listeners = new Set<BackendEventListener>();
  private readonly maxNonJsonBeforeHandshake: number;
  /** Deferred replies for approval requests the UI has not answered yet, keyed by request id. */
  private readonly serverRequestReplies = new Map<string, (result: unknown) => void>();
  private initializeResultValue: InitializeResult | undefined;
  private threadId: string | undefined;
  private handshakeComplete = false;
  private readonly onClosed: ((reason: Error) => void) | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private closingIntentionally = false;
  private closedNotified = false;

  private constructor(options: CodexBackendOptions, rpc: RpcClient) {
    this.rpc = rpc;
    this.transport = options.transport;
    this.cwd = options.cwd;
    this.maxNonJsonBeforeHandshake = options.maxNonJsonLinesBeforeHandshake ?? 20;
    this.onClosed = options.onClosed;
  }

  /**
   * Starts the protocol side: `initialize` → response → `initialized`. The Thread itself is
   * opened separately by `startThread()` so the CLI can report a startup failure before the
   * alt screen is entered.
   */
  static async open(options: CodexBackendOptions): Promise<CodexBackend> {
    let backend: CodexBackend | undefined;
    const rpc = new RpcClient({
      write: (line) => options.transport.write(line),
      clientInfo: {
        name: options.clientInfo.name,
        version: options.clientInfo.version,
        title: options.clientInfo.title ?? null,
      },
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
      onInvalidLine: (line, error, count) => backend?.handleInvalidLine(line, error, count),
      onProtocolViolation: (message) => options.transport.logLine(`# protocol violation: ${message}`),
      onClose: (reason) => backend?.handleClosed(reason),
    });

    backend = new CodexBackend(options, rpc);
    backend.attach();

    try {
      backend.initializeResultValue = await rpc.handshake();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const tail = options.transport.stderrTail().trim();
      try {
        await options.transport.stop();
      } catch {
        // Startup is failing anyway; do not mask the original error.
      }
      throw new Error(`codex app-server 启动失败：${detail}${tail ? `\n--- stderr ---\n${tail}` : ""}`);
    }

    backend.handshakeComplete = true;
    return backend;
  }

  /** What `initialize` answered: `userAgent`, the server's `codexHome`, platform fields. */
  get initializeResult(): InitializeResult | undefined {
    return this.initializeResultValue;
  }

  /** Path of the backend's stderr log (for the future `/logs` command). */
  get logPath(): string | undefined {
    return this.transport.logPath;
  }

  get pendingRequestCount(): number {
    return this.rpc.pendingRequestCount;
  }

  onEvent(listener: BackendEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startThread(): Promise<ThreadStartInfo> {
    const params: v2.ThreadStartParams = {
      cwd: this.cwd,
      config: { "tools.update_plan.enabled": true },
      historyMode: "paginated",
      ephemeral: false,
    };
    const response = await this.rpc.request("thread/start", params);
    const info = parseThreadStartResponse(response, this.cwd);
    this.threadId = info.threadId;
    return info;
  }

  async resumeThread(threadId: string, options: ThreadSwitchOptions = {}): Promise<ThreadStartInfo> {
    const params: v2.ThreadResumeParams = {
      threadId,
      excludeTurns: true,
      ...(options.modelProvider === undefined || options.modelProvider === null
        ? {}
        : { modelProvider: options.modelProvider }),
    };
    const response = await this.rpc.request("thread/resume", params);
    const info = parseThreadStartResponse(response, this.cwd);
    this.threadId = info.threadId;
    return info;
  }

  async forkThread(threadId: string, options: ThreadSwitchOptions = {}): Promise<ThreadStartInfo> {
    const params: v2.ThreadForkParams = {
      threadId,
      excludeTurns: true,
      ...(options.modelProvider === undefined || options.modelProvider === null
        ? {}
        : { modelProvider: options.modelProvider }),
    };
    const response = await this.rpc.request("thread/fork", params);
    const info = parseThreadStartResponse(response, this.cwd);
    this.threadId = info.threadId;
    return info;
  }

  async startTurn(input: StartTurnInput): Promise<{ turnId: string }> {
    if (this.threadId === undefined) {
      throw new Error("cannot start a turn: no thread has been started yet");
    }
    const params: v2.TurnStartParams = {
      threadId: this.threadId,
      input: (input.input ?? buildUserInput(input.text)) as v2.TurnStartParams["input"],
    };
    if (input.clientUserMessageId !== undefined) params.clientUserMessageId = input.clientUserMessageId;
    if (input.model !== undefined) params.model = input.model;
    const response = await this.rpc.request("turn/start", params);
    const turnId = asString(childRecord(response, "turn")?.id);
    if (turnId === undefined) {
      throw new Error("turn/start response has no turn.id");
    }
    return { turnId };
  }

  async steerTurn(input: SteerTurnInput): Promise<{ turnId: string }> {
    if (this.threadId === undefined) {
      throw new Error("cannot steer a turn: no thread has been started yet");
    }
    const params: v2.TurnSteerParams = {
      threadId: this.threadId,
      expectedTurnId: input.expectedTurnId,
      clientUserMessageId: input.clientUserMessageId,
      input: input.input as v2.TurnSteerParams["input"],
    };
    try {
      const response = await this.rpc.request("turn/steer", params);
      return { turnId: asString(childRecord(response, "turnId")) ?? input.expectedTurnId };
    } catch (error) {
      throw toBackendRequestError(error);
    }
  }

  async interruptTurn(turnId: string): Promise<void> {
    if (this.threadId === undefined) return;
    try {
      await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId });
    } catch (error) {
      // Interrupting a finished or already-interrupted turn is a no-op, not a failure.
      if (error instanceof RpcError && error.code === -32600 && /no active turn/i.test(error.message)) return;
      throw error;
    }
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.rpc.request<T>(method, params);
  }

  /** One request with its own deadline (the reconnect heartbeat ping, §1.3). */
  requestWithTimeout<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    return this.rpc.request<T>(method, params, { timeoutMs });
  }

  /** Drops the protocol connection without touching the process (the caller reaps it). */
  disconnect(reason: Error = new ConnectionLostError("codex app-server connection lost")): void {
    this.rpc.close(reason);
  }

  answerServerRequest(requestId: RequestId, result: unknown): void {
    const key = String(requestId);
    const resolve = this.serverRequestReplies.get(key);
    if (resolve === undefined) return;
    this.serverRequestReplies.delete(key);
    resolve(result);
  }

  abandonServerRequest(requestId: RequestId): void {
    const key = String(requestId);
    const resolve = this.serverRequestReplies.get(key);
    if (resolve === undefined) return;
    this.serverRequestReplies.delete(key);
    resolve(NO_REPLY);
  }

  log(message: string): void {
    this.transport.logLine(message);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closingIntentionally = true;
    this.rpc.close(new Error("codex app-server shutting down"));
    this.shutdownPromise = (async () => {
      try {
        await this.transport.stop();
      } catch {
        // Shutdown must never throw: the terminal is already restored by the time we get here.
      }
    })();
    return this.shutdownPromise;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private attach(): void {
    this.transport.stdout.setEncoding("utf8");
    this.transport.stdout.on("data", (chunk: string) => this.rpc.handleChunk(chunk));

    this.rpc.onNotification((notification) => this.handleNotification(notification));
    this.rpc.onServerRequest((request) => this.handleServerRequest(request));

    this.transport.onExit((exit) => {
      this.emit({ type: "backend-exited", expected: exit.expected, code: exit.code, signal: exit.signal });
      this.rpc.close(
        new ConnectionLostError(
          `codex app-server exited (code=${String(exit.code)} signal=${String(exit.signal)})`,
        ),
      );
    });
  }

  /**
   * Non-JSON stdout is noise, not a protocol error: the server sends no reply for one and
   * only complains on stderr. Before the handshake it is treated as a stuck/broken child.
   */
  /**
   * Server-request dispatch (`interaction-approvals-steer.md` §1/§2, `app-server-protocol` §7).
   *
   * - v2 approvals become `approval-request` events and stay unanswered (the returned
   *   promise resolves when the UI answers or abandons the request).
   * - Legacy v1 approvals are never rendered: log and decline immediately, never hang.
   * - A malformed approval still gets its safe decline result.
   * - Everything else goes through the documented non-approval seam below.
   */
  private handleServerRequest(request: ServerRequest): unknown | Promise<unknown> {
    const approval = parseApprovalRequest(request);
    if (approval !== undefined) return this.requestApproval(request.id, approval);

    if (isApprovalMethod(request.method)) {
      const legacy = request.method === "execCommandApproval" || request.method === "applyPatchApproval";
      this.transport.logLine(
        legacy
          ? `# legacy v1 server request declined safely: ${request.method}`
          : `# invalid approval params: ${request.method} (missing threadId/turnId/itemId)`,
      );
      return safeDeclineResult(request.method) ?? NO_REPLY;
    }

    return this.handleNonApprovalServerRequest(request);
  }

  private requestApproval(requestId: RequestId, approval: ApprovalRequest): Promise<unknown> {
    return new Promise<unknown>((resolve) => {
      // Register the reply before emitting: a listener may decline synchronously
      // (non-current-thread refusal), and that answer must win.
      this.serverRequestReplies.set(String(requestId), resolve);
      this.emit({ type: "approval-request", requestId, ...approval });
    });
  }

  /**
   * Dispatch seam for the non-approval server requests (`item/tool/requestUserInput`, MCP
   * elicitation, …). Supported payloads become `user-request` events and stay unanswered
   * until the UI replies; unsupported modes, malformed payloads and unknown methods are
   * declined with their protocol payload and logged — never a dangling callback, which would
   * wedge the turn.
   */
  protected handleNonApprovalServerRequest(request: ServerRequest): unknown | Promise<unknown> {
    const params = asRecord(request.params);

    if (request.method === "item/tool/requestUserInput") {
      if (params !== undefined && parseUserInputRequest(params) !== undefined) {
        return this.requestUserRequest(request.id, "question", request.method, params);
      }
      this.transport.logLine(`# malformed user input request declined safely: ${request.method}`);
      return safeDeclineResult(request.method) ?? null;
    }

    if (request.method === "mcpServer/elicitation/request") {
      const parsed = params === undefined ? undefined : parseElicitationRequest(params);
      if (parsed !== undefined && parsed.kind !== "unsupported" && params !== undefined) {
        return this.requestUserRequest(request.id, "elicitation", request.method, params);
      }
      const mode = parsed?.kind === "unsupported" ? parsed.mode : "malformed";
      this.transport.logLine(`# unsupported or malformed elicitation declined safely: ${mode}`);
      return safeDeclineResult(request.method) ?? null;
    }

    this.transport.logLine(`# unhandled non-approval server request declined safely: ${request.method}`);
    return safeDeclineResult(request.method) ?? null;
  }

  /** Registers the deferred reply before emitting: a listener may decline synchronously. */
  private requestUserRequest(
    requestId: RequestId,
    kind: UserRequestKind,
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve) => {
      this.serverRequestReplies.set(String(requestId), resolve);
      this.emit({
        type: "user-request",
        kind,
        method,
        requestId,
        threadId: asString(params.threadId) ?? "",
        turnId: asString(params.turnId) ?? "",
        itemId: kind === "question" ? (asString(params.itemId) ?? "") : "",
        params,
      });
    });
  }

  private handleInvalidLine(line: string, error: string, count: number): void {
    this.transport.logLine(`# [stdout non-JSON #${count}] ${line} (${error})`);
    if (!this.handshakeComplete && count > this.maxNonJsonBeforeHandshake) {
      this.rpc.close(
        new Error(`app-server wrote ${count} non-JSON stdout lines before the handshake completed`),
      );
    }
  }

  private handleClosed(reason: Error): void {
    if (this.closedNotified || this.closingIntentionally) return;
    this.closedNotified = true;
    this.onClosed?.(reason);
  }

  private handleNotification(notification: ServerNotification): void {
    const params = asRecord(notification.params) ?? {};
    const threadId = asString(params.threadId) ?? this.threadId ?? "";

    switch (notification.method) {
      case "thread/status/changed": {
        const status = asString(childRecord(params, "status")?.type);
        if (status !== undefined) this.emit({ type: "thread-status", status });
        return;
      }
      case "turn/started": {
        const turnId = asString(childRecord(params, "turn")?.id);
        if (turnId !== undefined) this.emit({ type: "turn-started", threadId, turnId });
        return;
      }
      case "turn/completed": {
        const turn = childRecord(params, "turn");
        const turnId = asString(turn?.id);
        const status = asString(turn?.status);
        if (turnId === undefined || !isTerminalTurnStatus(status)) return;
        const errorRecord = childRecord(turn, "error");
        const errorMessage = asString(errorRecord?.message);
        const codexErrorInfo = formatErrorInfo(errorRecord?.codexErrorInfo);
        const additionalDetails = asString(errorRecord?.additionalDetails);
        const errorDetails =
          codexErrorInfo === undefined && additionalDetails === undefined
            ? undefined
            : {
                ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
                ...(additionalDetails === undefined ? {} : { additionalDetails }),
              };
        this.emit({
          type: "turn-completed",
          threadId,
          turnId,
          status,
          ...(errorMessage === undefined ? {} : { errorMessage }),
          ...(errorDetails === undefined ? {} : { errorDetails }),
        });
        return;
      }
      case "item/started":
      case "item/completed": {
        const item = mapItem(params.item);
        const turnId = asString(params.turnId);
        if (item === undefined || turnId === undefined) return;
        this.emit({ type: notification.method === "item/started" ? "item-started" : "item-completed", threadId, turnId, item });
        return;
      }
      case "item/agentMessage/delta": {
        const itemId = asString(params.itemId);
        const delta = asString(params.delta);
        const turnId = asString(params.turnId);
        if (itemId === undefined || delta === undefined || turnId === undefined) return;
        this.emit({ type: "agent-message-delta", threadId, turnId, itemId, delta });
        return;
      }
      case "item/reasoning/summaryPartAdded": {
        const itemId = asString(params.itemId);
        const turnId = asString(params.turnId);
        const summaryIndex = asNumber(params.summaryIndex);
        if (itemId === undefined || turnId === undefined || summaryIndex === undefined) return;
        this.emit({ type: "reasoning-summary-part-added", threadId, turnId, itemId, summaryIndex });
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        const itemId = asString(params.itemId);
        const turnId = asString(params.turnId);
        const delta = asString(params.delta);
        const summaryIndex = asNumber(params.summaryIndex);
        if (itemId === undefined || turnId === undefined || delta === undefined || summaryIndex === undefined) return;
        this.emit({ type: "reasoning-summary-delta", threadId, turnId, itemId, summaryIndex, delta });
        return;
      }
      case "item/reasoning/textDelta": {
        const itemId = asString(params.itemId);
        const turnId = asString(params.turnId);
        const delta = asString(params.delta);
        const contentIndex = asNumber(params.contentIndex);
        if (itemId === undefined || turnId === undefined || delta === undefined || contentIndex === undefined) return;
        this.emit({ type: "reasoning-text-delta", threadId, turnId, itemId, contentIndex, delta });
        return;
      }
      case "item/commandExecution/outputDelta": {
        const itemId = asString(params.itemId);
        const turnId = asString(params.turnId);
        const delta = asString(params.delta);
        if (itemId === undefined || turnId === undefined || delta === undefined) return;
        this.emit({ type: "command-output-delta", threadId, turnId, itemId, delta });
        return;
      }
      case "item/fileChange/patchUpdated": {
        const itemId = asString(params.itemId);
        const turnId = asString(params.turnId);
        const changes = asArray(params.changes);
        if (itemId === undefined || turnId === undefined || changes === undefined) return;
        this.emit({ type: "file-change-patch-updated", threadId, turnId, itemId, changes });
        return;
      }
      case "turn/diff/updated": {
        const turnId = asString(params.turnId);
        const diff = asString(params.diff);
        if (turnId === undefined || diff === undefined) return;
        this.emit({ type: "turn-diff-updated", threadId, turnId, diff });
        return;
      }
      case "turn/plan/updated": {
        const turnId = asString(params.turnId);
        const plan = asArray(params.plan);
        if (turnId === undefined || plan === undefined) return;
        this.emit({
          type: "plan-updated",
          threadId,
          turnId,
          explanation: asString(params.explanation) ?? null,
          plan,
        });
        return;
      }
      case "warning": {
        const message = asString(params.message);
        if (message !== undefined) this.emit({ type: "warning", message });
        return;
      }
      case "error": {
        const message = asString(childRecord(params, "error")?.message);
        if (message === undefined) return;
        this.emit({ type: "error", message, willRetry: params.willRetry === true });
        return;
      }
      case "thread/tokenUsage/updated": {
        const usage = childRecord(params, "tokenUsage");
        const totals = childRecord(usage, "total") ?? childRecord(usage, "last");
        const usedTokens = asNumber(totals?.totalTokens);
        const totalTokens = asNumber(usage?.modelContextWindow);
        if (usedTokens !== undefined && totalTokens !== undefined && totalTokens > 0) {
          this.emit({ type: "token-usage", threadId, usedTokens, totalTokens });
        }
        return;
      }
      case "thread/compacted": {
        const turnId = asString(params.turnId);
        if (turnId !== undefined) this.emit({ type: "thread-compacted", threadId, turnId });
        return;
      }
      case "serverRequest/resolved": {
        const requestId = params.requestId;
        if (typeof requestId !== "number" && typeof requestId !== "string") return;
        // The server resolved it (answered elsewhere, withdrawn, or turn transition): drop the
        // deferred reply first so a late UI answer cannot write a duplicate result frame.
        this.abandonServerRequest(requestId);
        this.emit({ type: "server-request-resolved", threadId, requestId });
        return;
      }
      default:
        // Unknown and not-yet-rendered notifications (plan, token usage, reasoning, …) are
        // ignored on purpose; later tickets subscribe to them.
        return;
    }
  }

  private emit(event: BackendEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A UI listener throwing must not break the protocol loop.
      }
    }
  }
}

/** Maps a protocol item onto the slice of it this UI version renders. */
export function mapItem(rawItem: unknown): StreamItem | undefined {
  const item = asRecord(rawItem);
  const id = asString(item?.id);
  if (item === undefined || id === undefined) return undefined;
  const raw: Readonly<Record<string, unknown>> = item;

  switch (item.type) {
    case "userMessage": {
      const parts = asArray(item.content) ?? [];
      const text = parts.map((part) => asString(asRecord(part)?.text) ?? "").join("");
      const images = parts
        .map((part) => asRecord(part))
        .filter((part) => asString(part?.type) === "localImage")
        .map((part) => asString(part?.path))
        .filter((path): path is string => path !== undefined);
      const clientId = asString(item.clientId);
      return {
        kind: "user-message",
        id,
        text,
        ...(images.length === 0 ? {} : { images }),
        ...(clientId === undefined ? {} : { clientId }),
      };
    }
    case "agentMessage":
      return { kind: "agent-message", id, text: asString(item.text) ?? "" };
    case "reasoning":
      return {
        kind: "reasoning",
        id,
        summary: stringArray(item.summary),
        content: stringArray(item.content),
        raw,
      };
    case "commandExecution":
      return {
        kind: "command",
        id,
        command: asString(item.command) ?? "",
        cwd: asString(item.cwd) ?? null,
        status: asCommandStatus(item.status),
        aggregatedOutput: asString(item.aggregatedOutput) ?? "",
        exitCode: asNumber(item.exitCode) ?? null,
        durationMs: asNumber(item.durationMs) ?? null,
        raw,
      };
    case "mcpToolCall": {
      const result = extractMcpResult(item.result);
      return {
        kind: "mcp",
        id,
        server: asString(item.server) ?? "",
        tool: asString(item.tool) ?? "",
        status: asMcpStatus(item.status),
        arguments: item.arguments,
        resultText: result.text,
        images: result.images,
        errorMessage: asString(childRecord(item, "error")?.message) ?? null,
        durationMs: asNumber(item.durationMs) ?? null,
        raw,
      };
    }
    case "webSearch":
      return {
        kind: "web-search",
        id,
        query: asString(item.query) ?? "",
        results: asArray(item.results) ?? null,
        raw,
      };
    case "plan":
      return { kind: "plan-text", id, text: asString(item.text) ?? "", raw };
    case "fileChange":
      return {
        kind: "file-change",
        id,
        changes: parseFileChanges(asArray(item.changes) ?? []),
        status: asCommandStatus(item.status),
        raw,
      };
    default:
      return { kind: "other", id, itemType: asString(item.type) ?? "unknown", raw };
  }
}

function stringArray(value: unknown): readonly string[] {
  return (asArray(value) ?? []).flatMap((entry) => {
    const text = asString(entry);
    return text === undefined ? [] : [text];
  });
}

function asCommandStatus(value: unknown): "inProgress" | "completed" | "failed" | "declined" {
  const status = asString(value);
  return status === "completed" || status === "failed" || status === "declined" ? status : "inProgress";
}

function asMcpStatus(value: unknown): "inProgress" | "completed" | "failed" {
  const status = asString(value);
  return status === "completed" || status === "failed" ? status : "inProgress";
}

/** `McpToolCallResult.content` → text preview + inline image payloads preserved for #22. */
function extractMcpResult(value: unknown): {
  readonly text: string;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
} {
  const content = asArray(asRecord(value)?.content) ?? [];
  const texts: string[] = [];
  const images: { data: string; mimeType: string }[] = [];

  for (const entry of content) {
    const record = asRecord(entry);
    const type = asString(record?.type);
    if (type === "text") {
      const text = asString(record?.text);
      if (text !== undefined) texts.push(text);
    } else if (type === "image") {
      const data = asString(record?.data);
      if (data !== undefined) images.push({ data, mimeType: asString(record?.mimeType) ?? "image/png" });
    }
  }
  return { text: texts.join("\n"), images };
}

/** Parses a `thread/start` response leniently, backfilling the effective configuration. */
export function parseThreadStartResponse(response: unknown, fallbackCwd: string): ThreadStartInfo {
  const record = asRecord(response) ?? {};
  const thread = asRecord(record.thread) ?? {};
  const threadId = asString(thread.id);
  if (threadId === undefined) {
    throw new Error("thread/start response has no thread.id");
  }

  return {
    threadId,
    cwd: asString(record.cwd) ?? asString(thread.cwd) ?? fallbackCwd,
    model: asString(record.model) ?? asString(thread.model) ?? null,
    reasoningEffort: asString(record.reasoningEffort) ?? asString(thread.reasoningEffort) ?? null,
    approvalPolicy: formatApprovalPolicy(record.approvalPolicy),
    sandbox: formatSandboxPolicy(record.sandbox),
    historyMode: asString(thread.historyMode) ?? asString(record.historyMode) ?? null,
    threadStatus: asString(asRecord(thread.status)?.type) ?? null,
    ...providerField(asString(record.modelProvider) ?? asString(thread.modelProvider)),
  };
}

/** Optional provider field: omitted when the server did not report one (older responses). */
function providerField(value: string | undefined): { modelProvider?: string } {
  return value === undefined ? {} : { modelProvider: value };
}

/** `AskForApproval` may be a string enum or the experimental `{granular: …}` object. */
export function formatApprovalPolicy(value: unknown): string | null {
  const plain = asString(value);
  if (plain !== undefined) return plain;
  if (asRecord(value)?.granular !== undefined) return "granular";
  return null;
}

/** `SandboxPolicy` is an object on the wire, never the CLI's short string. */
export function formatSandboxPolicy(value: unknown): string | null {
  const plain = asString(value);
  if (plain !== undefined) return plain;

  const policy = asRecord(value);
  const type = asString(policy?.type);
  if (type === undefined) return null;
  const network = policy?.networkAccess;
  const withNetwork = network === true || network === "enabled";

  switch (type) {
    case "dangerFullAccess":
      return "danger-full-access";
    case "readOnly":
      return withNetwork ? "read-only+net" : "read-only";
    case "workspaceWrite":
      return withNetwork ? "workspace-write+net" : "workspace-write";
    case "externalSandbox":
      return "external";
    default:
      return type;
  }
}

function isTerminalTurnStatus(status: string | undefined): status is TurnTerminalStatus {
  return status === "completed" || status === "interrupted" || status === "failed";
}

/** `TurnError.codexErrorInfo` is an open string-or-object union: keep its wire form readable. */
function formatErrorInfo(value: unknown): string | undefined {
  const plain = asString(value);
  if (plain !== undefined) return plain;
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** Maps protocol errors onto the domain error the UI classifies on. */
export function toBackendRequestError(error: unknown): unknown {
  if (error instanceof RpcError) return new BackendRequestError(error.code, error.message, error.data);
  return error;
}
