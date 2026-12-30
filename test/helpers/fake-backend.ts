import type { RequestId } from "../../src/protocol/framing.js";
import type {
  BackendClient,
  BackendEvent,
  BackendEventListener,
  StartTurnInput,
  SteerTurnInput,
  ThreadStartInfo,
  ThreadSwitchOptions,
} from "../../src/backend/backend.js";

export type WireSteerInput = SteerTurnInput & { threadId: string };

export const FAKE_THREAD: ThreadStartInfo = {
  threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
  cwd: "/tmp/codex-tui-work",
  model: "gpt-6.3-astra",
  reasoningEffort: "medium",
  approvalPolicy: "on-request",
  sandbox: "read-only",
  historyMode: "paginated",
};

/**
 * Scripted backend implementing `BackendClient`. Tests push `BackendEvent`s into it exactly
 * as the real `CodexBackend` would emit them from protocol notifications.
 */
export class FakeBackend implements BackendClient {
  readonly logPath = "/tmp/fake-codex/app-server.log";
  readonly threadInfo: ThreadStartInfo;
  readonly turns: StartTurnInput[] = [];
  /** Recorded as the wire params the real backend would send, including `threadId`. */
  readonly steers: WireSteerInput[] = [];
  readonly interrupted: string[] = [];
  readonly order: string[] | undefined;

  startThreadCalls = 0;
  shutdownCalls = 0;
  startTurnError: Error | undefined;
  /** Test hook for deferred/failed starts; records the call before invoking. */
  startTurnHandler: ((input: StartTurnInput) => Promise<{ turnId: string }>) | undefined;
  steerError: Error | undefined;
  /** Test hook for deferred/failed steers; records the wire call before invoking. */
  steerHandler: ((input: WireSteerInput) => Promise<{ turnId: string }>) | undefined;
  interruptError: Error | undefined;
  resumeError: Error | undefined;
  forkError: Error | undefined;
  /** `thread.status.type` the fake's resume reply reports (reconnect reconciliation, C1). */
  threadStatus: string | null = null;

  /** Recorded `thread/resume` / `thread/fork` calls (App integration assertions). */
  readonly resumeCalls: { threadId: string; options: ThreadSwitchOptions | undefined }[] = [];
  readonly forkCalls: { threadId: string; options: ThreadSwitchOptions | undefined }[] = [];
  /** Recorded requests and scripted responses/errors per method (history + picker tests). */
  readonly requests: { method: string; params: unknown }[] = [];
  /** Recorded `answerServerRequest` calls (approval replies), in order. */
  readonly serverRequestAnswers: { requestId: RequestId; result: unknown }[] = [];
  readonly abandonedServerRequests: RequestId[] = [];
  readonly logs: string[] = [];
  private readonly responses = new Map<string, unknown[]>();
  private readonly errors = new Map<string, Error[]>();

  private turnCounter = 0;
  private readonly listeners = new Set<BackendEventListener>();

  constructor(options: { threadInfo?: ThreadStartInfo; order?: string[] } = {}) {
    this.threadInfo = options.threadInfo ?? FAKE_THREAD;
    this.order = options.order;
  }

  startThread(): Promise<ThreadStartInfo> {
    this.startThreadCalls += 1;
    // `/new` always yields a distinct thread; the app's initial thread is injected separately.
    return Promise.resolve({ ...this.threadInfo, threadId: "01b2c761-9004-7892-bd68-22997978cdaa" });
  }

  resumeThread(threadId: string, options?: ThreadSwitchOptions): Promise<ThreadStartInfo> {
    this.resumeCalls.push({ threadId, options });
    if (this.resumeError) return Promise.reject(this.resumeError);
    return Promise.resolve(this.infoFor(threadId));
  }

  forkThread(threadId: string, options?: ThreadSwitchOptions): Promise<ThreadStartInfo> {
    this.forkCalls.push({ threadId, options });
    if (this.forkError) return Promise.reject(this.forkError);
    const forkedId = `forked-${this.forkCalls.length}`;
    return Promise.resolve(this.infoFor(forkedId));
  }

  startTurn(input: StartTurnInput): Promise<{ turnId: string }> {
    this.turns.push(input);
    if (this.startTurnHandler) return this.startTurnHandler(input);
    if (this.startTurnError) return Promise.reject(this.startTurnError);
    this.turnCounter += 1;
    return Promise.resolve({ turnId: `turn-${this.turnCounter}` });
  }

  steerTurn(input: SteerTurnInput): Promise<{ turnId: string }> {
    const wire = { threadId: this.threadInfo.threadId, ...input };
    this.steers.push(wire);
    if (this.steerHandler) return this.steerHandler(wire);
    if (this.steerError) return Promise.reject(this.steerError);
    return Promise.resolve({ turnId: input.expectedTurnId });
  }

  interruptTurn(turnId: string): Promise<void> {
    if (this.interruptError) return Promise.reject(this.interruptError);
    this.interrupted.push(turnId);
    return Promise.resolve();
  }

  request<T = unknown>(method = "", params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    const error = this.errors.get(method)?.shift();
    if (error !== undefined) return Promise.reject(error);
    const response = this.responses.get(method)?.shift();
    if (response !== undefined) return Promise.resolve(response as T);
    return Promise.resolve({} as T);
  }

  answerServerRequest(requestId: RequestId, result: unknown): void {
    this.serverRequestAnswers.push({ requestId, result });
  }

  abandonServerRequest(requestId: RequestId): void {
    this.abandonedServerRequests.push(requestId);
  }

  log(message: string): void {
    this.logs.push(message);
  }

  /** Queues one response for the next request to `method`. */
  respond(method: string, response: unknown): void {
    const queue = this.responses.get(method) ?? [];
    queue.push(response);
    this.responses.set(method, queue);
  }

  /** Queues one rejection for the next request to `method`. */
  fail(method: string, error: Error): void {
    const queue = this.errors.get(method) ?? [];
    queue.push(error);
    this.errors.set(method, queue);
  }

  private infoFor(threadId: string): ThreadStartInfo {
    return {
      ...this.threadInfo,
      threadId,
      modelProvider: this.threadInfo.modelProvider ?? "openai",
      threadStatus: this.threadStatus,
    };
  }

  onEvent(listener: BackendEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  shutdown(): Promise<void> {
    this.shutdownCalls += 1;
    this.order?.push("backend.shutdown");
    return Promise.resolve();
  }

  /** Pushes one backend event to every subscriber, synchronously. */
  emit(event: BackendEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
