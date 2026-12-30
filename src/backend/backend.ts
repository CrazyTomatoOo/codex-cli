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

/** Inline MCP image payload, preserved verbatim for the media slice (ticket #22). */
export interface McpImagePayload {
  readonly data: string;
  readonly mimeType: string;
}

export type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined";

/**
 * The parts of a protocol item the timeline renders.
 *
 * `raw` carries the original protocol item for the session data layer; the typed fields are
 * the render-ready projection. User/agent items keep their original shape unchanged.
 */
export type StreamItem =
  | { readonly kind: "user-message"; readonly id: string; readonly text: string }
  | { readonly kind: "agent-message"; readonly id: string; readonly text: string }
  | {
      readonly kind: "reasoning";
      readonly id: string;
      readonly summary: readonly string[];
      readonly content: readonly string[];
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "command";
      readonly id: string;
      readonly command: string;
      readonly cwd: string | null;
      readonly status: CommandExecutionStatus;
      readonly aggregatedOutput: string;
      readonly exitCode: number | null;
      readonly durationMs: number | null;
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "mcp";
      readonly id: string;
      readonly server: string;
      readonly tool: string;
      readonly status: "inProgress" | "completed" | "failed";
      readonly arguments: unknown;
      readonly resultText: string;
      readonly images: readonly McpImagePayload[];
      readonly errorMessage: string | null;
      readonly durationMs: number | null;
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "web-search";
      readonly id: string;
      readonly query: string;
      readonly results: readonly unknown[] | null;
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "plan-text";
      readonly id: string;
      readonly text: string;
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "other";
      readonly id: string;
      readonly itemType: string;
      readonly raw?: Readonly<Record<string, unknown>>;
    };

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
      /** Extra diagnostics (codexErrorInfo / additionalDetails) for the error card. */
      readonly errorDetails?: string;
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
  | {
      readonly type: "reasoning-summary-part";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly summaryIndex: number;
    }
  | {
      readonly type: "reasoning-summary-delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly summaryIndex: number;
      readonly delta: string;
    }
  | {
      readonly type: "reasoning-text-delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly contentIndex: number;
      readonly delta: string;
    }
  | {
      readonly type: "command-output-delta";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly delta: string;
    }
  | {
      readonly type: "plan-updated";
      readonly threadId: string;
      readonly turnId: string;
      readonly explanation: string | null;
      readonly steps: readonly {
        readonly step: string;
        readonly status: "pending" | "inProgress" | "completed";
      }[];
    }
  | {
      readonly type: "token-usage";
      readonly threadId: string;
      readonly usedTokens: number;
      readonly totalTokens: number;
    }
  | { readonly type: "compacted"; readonly threadId: string }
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