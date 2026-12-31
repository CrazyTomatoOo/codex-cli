import { asArray, asRecord, asString } from "../protocol/parse.js";

/**
 * Authoritative reconciliation after a reconnect (`docs/spec/reconnect-and-retry.md` §3.2).
 *
 * Kept as a pure planner so the merge rules are testable without a terminal: the app feeds
 * the local session projection and the server's latest two turns, then applies the plan to
 * the live cards (in-place spinner convergence, ordered backfill, divider, steer promotion).
 */

export interface LocalReconcileItem {
  readonly id: string;
  readonly inProgress: boolean;
}

export interface LocalReconcileTurn {
  readonly id: string;
  readonly items: readonly LocalReconcileItem[];
}

export interface ReconcileInput {
  /** Local turns, oldest first. */
  readonly localTurns: readonly LocalReconcileTurn[];
  /** `thread/turns/list` page as returned by the server: newest first, at most two turns. */
  readonly serverTurns: readonly unknown[];
  /** `response.thread.status.type` (`active` / `idle` / `systemError` / `notLoaded`). */
  readonly threadStatus: string | null;
  /** `clientUserMessageId`s of optimistic steer cards still marked `发送中`. */
  readonly pendingSteerClientIds: readonly string[];
}

export interface BackfillTurn {
  readonly turnId: string;
  readonly items: readonly Record<string, unknown>[];
}

export interface SteerMatch {
  readonly clientId: string;
  readonly itemId: string;
}

export interface ReconcilePlan {
  /** The server-confirmed running turn, or `null` when the old turn terminated. */
  readonly activeTurnId: string | null;
  /** Local spinner items the server did not confirm as `inProgress`; end them as interrupted. */
  readonly interruptedItemIds: readonly string[];
  /** Missing items per server turn, in original order, without duplicates. */
  readonly backfill: readonly BackfillTurn[];
  /** `true` for the regular branch: the old turn terminated, insert the dim divider. */
  readonly insertDivider: boolean;
  readonly steerMatched: readonly SteerMatch[];
  readonly steerMissing: readonly string[];
}

export function planReconciliation(input: ReconcileInput): ReconcilePlan {
  const serverTurns = input.serverTurns
    .map((raw) => asRecord(raw))
    .filter((turn): turn is Record<string, unknown> => turn !== undefined)
    // The spec asks for the latest two turns; be defensive if a caller passes more.
    .slice(0, 2);

  const confirmedInProgress = new Set<string>();
  for (const turn of serverTurns) {
    if (asString(turn.status) !== "inProgress") continue;
    for (const item of asArray(turn.items) ?? []) {
      const id = asString(asRecord(item)?.id);
      if (id !== undefined) confirmedInProgress.add(id);
    }
  }

  const interruptedItemIds: string[] = [];
  const localItemIds = new Set<string>();
  for (const turn of input.localTurns) {
    for (const item of turn.items) {
      localItemIds.add(item.id);
      if (item.inProgress && !confirmedInProgress.has(item.id)) interruptedItemIds.push(item.id);
    }
  }

  const activeTurn = serverTurns.find((turn) => asString(turn.status) === "inProgress");
  const activeTurnId = input.threadStatus === "active" && activeTurn !== undefined ? asString(activeTurn.id) ?? null : null;

  // The wire page is newest-first; backfill in ascending order so positions never reorder.
  const backfill: BackfillTurn[] = [];
  for (const turn of [...serverTurns].reverse()) {
    const turnId = asString(turn.id);
    if (turnId === undefined) continue;
    const items: Record<string, unknown>[] = [];
    for (const rawItem of asArray(turn.items) ?? []) {
      const item = asRecord(rawItem);
      const id = asString(item?.id);
      if (item === undefined || id === undefined || localItemIds.has(id)) continue;
      localItemIds.add(id);
      items.push(item);
    }
    backfill.push({ turnId, items });
  }

  const steerMatched: SteerMatch[] = [];
  const steerMissing: string[] = [];
  for (const clientId of input.pendingSteerClientIds) {
    const match = findSteerMatch(serverTurns, clientId);
    if (match === undefined) steerMissing.push(clientId);
    else steerMatched.push({ clientId, itemId: match });
  }

  return {
    activeTurnId,
    interruptedItemIds,
    backfill,
    insertDivider: activeTurnId === null,
    steerMatched,
    steerMissing,
  };
}

function findSteerMatch(serverTurns: readonly Record<string, unknown>[], clientId: string): string | undefined {
  for (const turn of serverTurns) {
    for (const rawItem of asArray(turn.items) ?? []) {
      const item = asRecord(rawItem);
      if (asString(item?.type) !== "userMessage") continue;
      if (asString(item?.clientId) !== clientId) continue;
      const id = asString(item?.id);
      if (id !== undefined) return id;
    }
  }
  return undefined;
}
