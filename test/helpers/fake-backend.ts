import type {
  BackendClient,
  BackendEvent,
  BackendEventListener,
  ThreadStartInfo,
} from "../../src/backend/backend.js";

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
  readonly turns: { text: string }[] = [];
  readonly interrupted: string[] = [];
  readonly order: string[] | undefined;

  startThreadCalls = 0;
  shutdownCalls = 0;
  startTurnError: Error | undefined;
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

  startTurn(input: { text: string }): Promise<{ turnId: string }> {
    if (this.startTurnError) return Promise.reject(this.startTurnError);
    this.turns.push({ text: input.text });
    this.turnCounter += 1;
    return Promise.resolve({ turnId: `turn-${this.turnCounter}` });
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