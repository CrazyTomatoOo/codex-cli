import type { TimerId } from "../clock.js";
import type { RequestId } from "../protocol/framing.js";
import type { ApprovalKind } from "../protocol/server-requests.js";
import type { UserRequestKind } from "./backend.js";
import { elicitationDeclineResult, emptyUserInputResult } from "./user-questions.js";

export type { ApprovalKind } from "../protocol/server-requests.js";

/** Every server request kind the serial modal queue renders. */
export type RequestKind = ApprovalKind | UserRequestKind;

/**
 * `pendingServerRequests` — the single source of truth for every server request still
 * waiting on the user (`interaction-approvals-steer.md` §0/§3).
 *
 * Keyed by the JSON-RPC **request** id, never by a notification `itemId`: the two id spaces
 * are independent and collide numerically. Insertion order is the modal FIFO order; settling
 * the middle entry never reorders the rest. Every operation is idempotent because replies,
 * `serverRequest/resolved`, `turn/completed` and disconnect cleanup can all race.
 */

export interface PendingRequestEntry {
  readonly requestId: RequestId;
  readonly kind: RequestKind;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  /** Approval params exactly as received (snake_case keys preserved). */
  readonly params: Readonly<Record<string, unknown>>;
  /** UI overlay handle; opaque here so the store stays UI- and pi-tui-free. */
  presentation?: unknown;
  /** Local timers that the settle path must clear (question wizards, #21). */
  timers?: readonly TimerId[];
  /** True while the user deferred this request (`codex.defer-request`, ticket #21). */
  suspended?: boolean;
  /** Timer budget left when suspended, so a resume continues the original deadline. */
  remainingTimeoutMs?: number;
  /** Absolute local deadline (`autoResolutionMs`), cleared when timers are cleared. */
  deadlineMs?: number;
}

/** The protocol-defined negative payload for a request kind (never a JSON-RPC error). */
export function declineResultFor(kind: RequestKind): unknown {
  if (kind === "permissions") return { permissions: {}, scope: "turn" };
  if (kind === "question") return emptyUserInputResult();
  if (kind === "elicitation") return elicitationDeclineResult();
  return { decision: "decline" };
}

export class PendingRequestStore {
  private readonly entries = new Map<string, PendingRequestEntry>();

  /** Adds an entry; a duplicate request id is ignored and returns `false`. */
  add(entry: PendingRequestEntry): boolean {
    const key = String(entry.requestId);
    if (this.entries.has(key)) return false;
    this.entries.set(key, entry);
    return true;
  }

  get(requestId: RequestId): PendingRequestEntry | undefined {
    return this.entries.get(String(requestId));
  }

  has(requestId: RequestId): boolean {
    return this.entries.has(String(requestId));
  }

  /** FIFO order: the first entry is the one whose dialog may be on screen. */
  list(): readonly PendingRequestEntry[] {
    return [...this.entries.values()];
  }

  first(): PendingRequestEntry | undefined {
    return this.entries.values().next().value as PendingRequestEntry | undefined;
  }

  /** The first entry in FIFO order that is not deferred; what may be presented next. */
  firstActive(): PendingRequestEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.suspended !== true) return entry;
    }
    return undefined;
  }

  /** The first deferred entry in FIFO order; what `Ctrl+T` restores. */
  firstSuspended(): PendingRequestEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.suspended === true) return entry;
    }
    return undefined;
  }

  get suspendedCount(): number {
    return this.list().filter((entry) => entry.suspended === true).length;
  }

  /** Marks an entry deferred without touching its queue position; idempotent. */
  suspend(requestId: RequestId): PendingRequestEntry | undefined {
    const entry = this.entries.get(String(requestId));
    if (entry === undefined) return undefined;
    entry.suspended = true;
    return entry;
  }

  /** Clears the deferred flag; idempotent and a no-op for unknown or settled ids. */
  resume(requestId: RequestId): PendingRequestEntry | undefined {
    const entry = this.entries.get(String(requestId));
    if (entry === undefined) return undefined;
    entry.suspended = false;
    return entry;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Removes one entry and returns it, or `undefined` when it is already settled. */
  settle(requestId: RequestId): PendingRequestEntry | undefined {
    const key = String(requestId);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    return entry;
  }

  /** Removes every entry belonging to one Turn; `turn/completed` fallback sweep. */
  settleTurn(turnId: string): readonly PendingRequestEntry[] {
    return this.settleWhere((entry) => entry.turnId === turnId);
  }

  /** Removes every entry belonging to one Thread (session switch, disconnect). */
  settleThread(threadId: string): readonly PendingRequestEntry[] {
    return this.settleWhere((entry) => entry.threadId === threadId);
  }

  clear(): readonly PendingRequestEntry[] {
    return this.settleWhere(() => true);
  }

  private settleWhere(predicate: (entry: PendingRequestEntry) => boolean): readonly PendingRequestEntry[] {
    const removed: PendingRequestEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (!predicate(entry)) continue;
      this.entries.delete(key);
      removed.push(entry);
    }
    return removed;
  }
}
