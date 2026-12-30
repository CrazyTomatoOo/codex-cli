/**
 * The seam between the TUI and the Codex backend.
 *
 * `src/ui/app.ts` depends only on this interface, never on `codex` specifics, so tests can
 * drive the whole UI with a scripted fake while the real implementation talks JSON-RPC over
 * a supervised child process.
 */

/** Effective thread configuration as reported by `thread/start`. */
export interface ThreadStartInfo {
  readonly threadId: string;
  readonly cwd: string;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly approvalPolicy: string | null;
  /** Formatted sandbox policy, e.g. `read-only` / `workspace-write+net`. */
  readonly sandbox: string | null;
  readonly historyMode: string | null;
  /** Provider reported by the server; used to retry after `modelProviderMismatch`. */
  readonly modelProvider?: string | null;
}

/** The parts of a protocol item the first vertical slice renders. */
export type StreamItem =
  | { readonly kind: "user-message"; readonly id: string; readonly text: string }
  | { readonly kind: "agent-message"; readonly id: string; readonly text: string }
  | { readonly kind: "other"; readonly id: string; readonly itemType: string };

export type TurnTerminalStatus = "completed" | "interrupted" | "failed";

export type BackendEvent =
  | { readonly type: "thread-status"; readonly status: string }
  | { readonly type: "turn-started"; readonly threadId: string; readonly turnId: string }
  | {
      readonly type: "turn-completed";
      readonly threadId: string;
      readonly turnId: string;
      readonly status: TurnTerminalStatus;
      readonly errorMessage?: string;
    }
  | { readonly type: "item-started"; readonly threadId: string; readonly turnId: string; readonly item: StreamItem }
  | { readonly type: "item-completed"; readonly threadId: string; readonly turnId: string; readonly item: StreamItem }
  | {
      readonly type: "agent-message-delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly delta: string;
    }
  | { readonly type: "warning"; readonly message: string }
  | { readonly type: "error"; readonly message: string; readonly willRetry: boolean }
  | {
      readonly type: "backend-exited";
      readonly expected: boolean;
      readonly code: number | null;
      readonly signal: string | null;
    };

export type BackendEventListener = (event: BackendEvent) => void;

/** Options for resuming/forking an existing thread through the backend seam. */
export interface ThreadSwitchOptions {
  /** Retry a `modelProviderMismatch` with the current provider passed explicitly. */
  readonly modelProvider?: string | null;
}

/** What the app may ask of a backend. */
export interface BackendClient {
  /** Opens a new Thread for the session's cwd. Called once, before the UI starts. */
  startThread(): Promise<ThreadStartInfo>;
  /** `thread/resume { excludeTurns: true }`; adopts the thread for later turns. */
  resumeThread(threadId: string, options?: ThreadSwitchOptions): Promise<ThreadStartInfo>;
  /** `thread/fork { excludeTurns: true }`; adopts the new thread for later turns. */
  forkThread(threadId: string, options?: ThreadSwitchOptions): Promise<ThreadStartInfo>;
  /** Starts a Turn with a single text input. */
  startTurn(input: { text: string }): Promise<{ turnId: string }>;
  /** Interrupts the given Turn; a no-op error from the server is swallowed. */
  interruptTurn(turnId: string): Promise<void>;
  /** Escape hatch for methods without a dedicated wrapper (e.g. `thread/list`). */
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  onEvent(listener: BackendEventListener): () => void;
  /** Idempotent: stops the backend process group and rejects in-flight requests. */
  shutdown(): Promise<void>;
  /** Path of this backend's stderr log, when it has one. */
  readonly logPath: string | undefined;
}