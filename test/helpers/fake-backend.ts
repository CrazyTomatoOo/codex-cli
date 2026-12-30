import type {
  BackendClient,
  BackendEvent,
  BackendEventListener,
  StartTurnInput,
  SteerTurnInput,
  ThreadStartInfo,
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

  private turnCounter = 0;
  private readonly listeners = new Set<BackendEventListener>();

  constructor(options: { threadInfo?: ThreadStartInfo; order?: string[] } = {}) {
    this.threadInfo = options.threadInfo ?? FAKE_THREAD;
    this.order = options.order;
  }

  startThread(): Promise<ThreadStartInfo> {
    this.startThreadCalls += 1;
    return Promise.resolve(this.threadInfo);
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

  request<T = unknown>(): Promise<T> {
    return Promise.resolve({} as T);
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
