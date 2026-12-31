/**
 * The seam between the TUI and the Codex backend.
 *
 * `src/ui/app.ts` depends only on this interface, never on `codex` specifics, so tests can
 * drive the whole UI with a scripted fake while the real implementation talks JSON-RPC over
 * a supervised child process.
 */

import type { RequestId } from "../protocol/framing.js";
import type { ApprovalKind } from "../protocol/server-requests.js";

/** Non-approval requests the TUI renders as question/elicitation modals (ticket #21). */
export type UserRequestKind = "question" | "elicitation";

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
  /**
   * `thread.status.type` from the `thread/start|resume|fork` reply (`active` / `idle` /
   * `systemError` / `notLoaded`). Reconnect reconciliation reads it here instead of issuing a
   * second `thread/read` (`reconnect-and-retry.md` §3.2, C1).
   */
  readonly threadStatus?: string | null;
  /** Provider reported by the server; used to retry after `modelProviderMismatch`. */
  readonly modelProvider?: string | null;
}

/** Inline MCP image payload, preserved verbatim for the media slice (ticket #22). */
export interface McpImagePayload {
  readonly data: string;
  readonly mimeType: string;
}

export type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined";

/** Protocol-shaped user input. Kept here so the UI seam speaks the wire vocabulary. */
export type UserInput =
  | { readonly type: "text"; readonly text: string; readonly text_elements: readonly unknown[] }
  | { readonly type: "localImage"; readonly path: string };

export interface StartTurnInput {
  readonly text: string;
  /** Defaults to a single text item built from `text`. */
  readonly input?: readonly UserInput[];
  readonly clientUserMessageId?: string;
  /** Session-level `/model` override for this turn and subsequent ones (never persisted). */
  readonly model?: string;
}

export interface SteerTurnInput {
  readonly expectedTurnId: string;
  readonly clientUserMessageId: string;
  readonly input: readonly UserInput[];
}

/** The parts of a protocol item the first vertical slice renders. */
export type StreamItem =
  | {
      readonly kind: "user-message";
      readonly id: string;
      readonly text: string;
      /** Echoed `clientUserMessageId` for optimistic steer cards. */
      readonly clientId?: string;
      /** `localImage` paths from the message content (user-pasted images). */
      readonly images?: readonly string[];
    }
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
      readonly kind: "file-change";
      readonly id: string;
      readonly changes: readonly {
        readonly path: string;
        readonly kind: "add" | "delete" | "update";
        readonly movePath: string | null;
        readonly diff: string;
      }[];
      readonly status: "inProgress" | "completed" | "failed" | "declined";
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "other";
      readonly id: string;
      readonly itemType: string;
      /** Raw protocol item, forwarded so the session store keeps full fidelity. */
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
      readonly errorDetails?: {
        readonly codexErrorInfo?: string;
        readonly additionalDetails?: string;
      };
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
  | { readonly type: "thread-compacted"; readonly threadId: string; readonly turnId: string }
  | {
      readonly type: "reasoning-summary-part-added";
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
      readonly type: "file-change-patch-updated";
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly changes: readonly unknown[];
    }
  | {
      readonly type: "turn-diff-updated";
      readonly threadId: string;
      readonly turnId: string;
      /** Aggregated unified diff for the whole turn (`turn/diff/updated`). */
      readonly diff: string;
    }
  | {
      readonly type: "plan-updated";
      readonly threadId: string;
      readonly turnId: string;
      readonly explanation: string | null;
      readonly plan: readonly unknown[];
    }
  | {
      readonly type: "token-usage";
      readonly threadId: string;
      readonly usedTokens: number;
      readonly totalTokens: number;
    }
  | {
      readonly type: "approval-request";
      readonly method: string;
      readonly requestId: RequestId;
      readonly kind: ApprovalKind;
      readonly threadId: string;
      readonly turnId: string;
      readonly itemId: string;
      /** Approval params verbatim (inner snake_case keys preserved). */
      readonly params: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "user-request";
      readonly kind: UserRequestKind;
      readonly method: string;
      readonly requestId: RequestId;
      readonly threadId: string;
      /** Empty when the elicitation is not correlated with a Turn (`turnId: null`). */
      readonly turnId: string;
      /** Empty for elicitations: they carry an `elicitationId`, not an item id. */
      readonly itemId: string;
      /** Request params verbatim (snake_case keys preserved). */
      readonly params: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "server-request-resolved";
      readonly threadId: string;
      readonly requestId: RequestId;
    }
  | {
      readonly type: "backend-exited";
      readonly expected: boolean;
      readonly code: number | null;
      readonly signal: string | null;
    };

export type BackendEventListener = (event: BackendEvent) => void;

/** Error a request sees when the connection that would carry it is gone (reconnect spec §1.2). */
export class ConnectionLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionLostError";
  }
}

/**
 * A JSON-RPC error surfaced through the domain seam. `code` is the protocol code
 * (`-32600` for the steer/interrupt fallbacks in `interaction-approvals-steer.md` §4).
 */
export class BackendRequestError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "BackendRequestError";
    this.code = code;
    this.data = data;
  }
}

/** The protocol code of a domain error, if it carries one. */
export function backendErrorCode(error: unknown): number | undefined {
  return error instanceof BackendRequestError ? error.code : undefined;
}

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
  startTurn(input: StartTurnInput): Promise<{ turnId: string }>;
  /** Adds input to an already-running Turn (`turn/steer`). */
  steerTurn(input: SteerTurnInput): Promise<{ turnId: string }>;
  /** Interrupts the given Turn; a no-op error from the server is swallowed. */
  interruptTurn(turnId: string): Promise<void>;
  /** Escape hatch for methods without a dedicated wrapper (e.g. `thread/list`). */
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  /**
   * Answers a pending server request with its protocol result payload. Idempotent: a request
   * that was already answered or already resolved server-side writes nothing.
   */
  answerServerRequest(requestId: RequestId, result: unknown): void;
  /** Drops a pending server request locally without writing a reply (disconnect cleanup). */
  abandonServerRequest(requestId: RequestId): void;
  /** Writes one diagnostic line to the backend log (non-current-thread refusals, legacy). */
  log(message: string): void;
  onEvent(listener: BackendEventListener): () => void;
  /** Idempotent: stops the backend process group and rejects in-flight requests. */
  shutdown(): Promise<void>;
  /** Path of this backend's stderr log, when it has one. */
  readonly logPath: string | undefined;
}
