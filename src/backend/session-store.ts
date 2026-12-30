import { asArray, asNumber, asRecord, asString } from "../protocol/parse.js";

/**
 * Session data model (the "data layer" of the timeline).
 *
 * This module owns the ordered history of a Thread — `Turn`s, each holding its `Item`s — and
 * projects both **live protocol notifications** and **restored history pages** into it.
 * It contains no rendering and no pi-tui imports on purpose: tickets #16/#18/#19/#24/#25/#26
 * share this object as the single source of truth, while the UI mounts its own views.
 *
 * Public surface (stable):
 * - `threadId`, `historyMode` / `paginated`, `mode` (`writable` | `read-only`)
 * - `turns` (ascending order), `getItem(id)`, `nextCursor`
 * - `replaceHistory` / `prependHistory` for `thread/turns/list` pages
 * - `applyNotification(method, params)` for live app-server notifications
 * - typed `append*` / `upsert*` helpers when a caller has already narrowed a payload
 *
 * Merge rules: turns are keyed by `turn.id`, items by `item.id`. A restored page replaces the
 * turn list it covers and honours a descending wire page by being reversed **by the caller**;
 * this module only ever stores ascending order. `nextCursor` is an opaque string and is never
 * parsed or rewritten.
 */

export type SessionHistoryMode = "paginated" | "legacy";
export type SessionAccessMode = "writable" | "read-only";

export type TurnStatus = "inProgress" | "completed" | "interrupted" | "failed";

export type ItemDisplayStatus = "inProgress" | "completed" | "failed" | "declined" | "interrupted";

export interface SessionPlanStep {
  readonly step: string;
  readonly status: "pending" | "inProgress" | "completed";
}

export interface SessionTurnError {
  readonly message: string;
  readonly codexErrorInfo: unknown;
  readonly additionalDetails: string | null;
}

export interface FileUpdate {
  readonly path: string;
  readonly kind: "add" | "delete" | "update";
  readonly movePath: string | null;
  readonly diff: string;
}

export interface SessionItemBase {
  readonly id: string;
  /** Bumped on every mutation so render caches can key on it. */
  readonly revision: number;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export type SessionItem =
  | (SessionItemBase & {
      readonly kind: "userMessage";
      readonly clientId: string | null;
      readonly text: string;
      /** `localImage` paths from the message content, kept for cards and `/export`. */
      readonly images: readonly string[];
    })
  | (SessionItemBase & { readonly kind: "agentMessage"; readonly text: string; readonly phase: string | null })
  | (SessionItemBase & {
      readonly kind: "reasoning";
      readonly summary: readonly string[];
      readonly content: readonly string[];
    })
  | (SessionItemBase & {
      readonly kind: "commandExecution";
      readonly command: string;
      readonly cwd: string | null;
      readonly status: "inProgress" | "completed" | "failed" | "declined";
      readonly aggregatedOutput: string;
      readonly exitCode: number | null;
      readonly durationMs: number | null;
    })
  | (SessionItemBase & {
      readonly kind: "fileChange";
      readonly changes: readonly FileUpdate[];
      readonly status: "inProgress" | "completed" | "failed" | "declined";
    })
  | (SessionItemBase & {
      readonly kind: "mcpToolCall";
      readonly server: string;
      readonly tool: string;
      readonly status: "inProgress" | "completed" | "failed";
      readonly arguments: unknown;
      readonly result: unknown;
      readonly error: SessionTurnError | null;
      readonly durationMs: number | null;
    })
  | (SessionItemBase & {
      readonly kind: "webSearch";
      readonly query: string;
      readonly action: unknown;
      readonly results: readonly unknown[] | null;
    })
  | (SessionItemBase & { readonly kind: "plan"; readonly text: string })
  | (SessionItemBase & { readonly kind: "contextCompaction" })
  | (SessionItemBase & {
      readonly kind: "other";
      readonly itemType: string;
      readonly raw: Readonly<Record<string, unknown>>;
    });

export interface SessionTurn {
  readonly id: string;
  readonly status: TurnStatus;
  readonly items: readonly SessionItem[];
  readonly error: SessionTurnError | null;
  readonly plan: readonly SessionPlanStep[] | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
}

export type SessionNoticeKind = "warning" | "error" | "compaction" | "info";

export interface SessionNotice {
  readonly kind: SessionNoticeKind;
  readonly text: string;
  readonly turnId: string | null;
  readonly willRetry: boolean | null;
}

export interface SessionThreadInit {
  readonly threadId: string;
  readonly historyMode?: string | null;
  readonly mode?: SessionAccessMode;
}

const TERMINAL_TURN_STATUSES: readonly TurnStatus[] = ["completed", "interrupted", "failed"];

export class SessionStore {
  private threadIdValue: string | null = null;
  private historyModeValue: SessionHistoryMode | null = null;
  private modeValue: SessionAccessMode = "writable";
  private nextCursorValue: string | null = null;
  private readonly turnList: MutableTurn[] = [];
  private readonly turnsById = new Map<string, MutableTurn>();
  /**
   * Export-only older turns (`/export` loads the whole history without mounting it). Kept in a
   * detached list so the visible timeline, its cache and `nextCursor` are untouched.
   */
  private readonly exportTurnList: MutableTurn[] = [];
  private readonly exportTurnsById = new Map<string, MutableTurn>();
  private readonly itemIndex = new Map<string, { readonly turnId: string; readonly item: SessionItem }>();
  private readonly noticeList: SessionNotice[] = [];
  private revisionValue = 0;

  constructor(init?: SessionThreadInit) {
    if (init) this.setThread(init);
  }

  get threadId(): string | null {
    return this.threadIdValue;
  }

  get historyMode(): SessionHistoryMode | null {
    return this.historyModeValue;
  }

  /** True only for the paginated history contract; legacy threads page differently. */
  get paginated(): boolean {
    return this.historyModeValue === "paginated";
  }

  get mode(): SessionAccessMode {
    return this.modeValue;
  }

  get turns(): readonly SessionTurn[] {
    return this.turnList;
  }

  get notices(): readonly SessionNotice[] {
    return this.noticeList;
  }

  /** Cursor for the next (older) `thread/turns/list` page; opaque, `null` means no more. */
  get nextCursor(): string | null {
    return this.nextCursorValue;
  }

  /**
   * Loaded history plus every older page the export loader fetched, ascending and merged by
   * `turn.id`/`item.id`. The mounted timeline never reads this: `/export` may load the whole
   * conversation without changing what the user sees or where they are scrolled.
   */
  get exportTurns(): readonly SessionTurn[] {
    if (this.exportTurnList.length === 0) return this.turnList;
    // An overlapping page boundary keeps the mounted turn: it holds the live streamed deltas.
    const older = this.exportTurnList.filter((turn) => !this.turnsById.has(turn.id));
    return older.length === 0 ? this.turnList : [...older, ...this.turnList];
  }

  /** Monotonic store revision; increments on every mutation (for render caches). */
  get revision(): number {
    return this.revisionValue;
  }

  setThread(init: SessionThreadInit): void {
    this.threadIdValue = init.threadId;
    this.historyModeValue = normalizeHistoryMode(init.historyMode);
    this.modeValue = init.mode ?? "writable";
  }

  setAccessMode(mode: SessionAccessMode): void {
    this.modeValue = mode;
  }

  setNextCursor(cursor: string | null): void {
    this.nextCursorValue = cursor;
  }

  reset(): void {
    this.threadIdValue = null;
    this.historyModeValue = null;
    this.modeValue = "writable";
    this.nextCursorValue = null;
    this.turnList.length = 0;
    this.turnsById.clear();
    this.exportTurnList.length = 0;
    this.exportTurnsById.clear();
    this.itemIndex.clear();
    this.noticeList.length = 0;
    this.touch();
  }

  /** Replaces the loaded history with an ascending page (already reversed by the caller). */
  replaceHistory(turns: readonly unknown[], nextCursor: string | null): void {
    this.turnList.length = 0;
    this.turnsById.clear();
    // A new session/page invalidates any export-only history loaded for the previous one.
    this.exportTurnList.length = 0;
    this.exportTurnsById.clear();
    this.itemIndex.clear();
    for (const turn of turns) this.upsertTurnRecord(turn);
    this.nextCursorValue = nextCursor;
    this.touch();
  }

  /** Prepends an older ascending page and moves the cursor further back. */
  prependHistory(turns: readonly unknown[], nextCursor: string | null): void {
    const existing = new Set(this.turnsById.keys());
    const fresh: MutableTurn[] = [];
    for (const raw of turns) {
      const turn = this.upsertTurnRecord(raw);
      if (!existing.has(turn.id)) fresh.push(turn);
    }
    const freshIds = new Set(fresh.map((turn) => turn.id));
    const merged = [...fresh, ...this.turnList.filter((turn) => !freshIds.has(turn.id))];
    this.turnList.length = 0;
    this.turnList.push(...merged);
    this.nextCursorValue = nextCursor;
    this.touch();
  }

  /**
   * Prepends an older ascending page **for export only** (`/export` pre-load).
   *
   * Merges by `turn.id`/`item.id` into a detached list: the mounted `turns`, `turnsById`,
   * `itemIndex` and `nextCursor` stay exactly as they were, so the timeline does not re-render
   * and the scroll position cannot move. Callers drop the extra data with `clearExportHistory()`
   * once the file is written.
   */
  prependExportHistory(turns: readonly unknown[]): void {
    const fresh: MutableTurn[] = [];
    for (const raw of turns) {
      const record = asRecord(raw);
      const id = asString(record?.id);
      if (record === undefined || id === undefined) continue;

      let turn = this.exportTurnsById.get(id);
      if (turn === undefined) {
        turn = { id, status: "inProgress", items: [], error: null, plan: null, startedAt: null, completedAt: null };
        this.exportTurnsById.set(id, turn);
        fresh.push(turn);
      }
      applyDetachedTurnRecord(turn, record);
    }
    if (fresh.length === 0) return;
    const freshIds = new Set(fresh.map((turn) => turn.id));
    const merged = [...fresh, ...this.exportTurnList.filter((turn) => !freshIds.has(turn.id))];
    this.exportTurnList.length = 0;
    this.exportTurnList.push(...merged);
  }

  /** Drops the export-only history (called after the file is written or the export is cancelled). */
  clearExportHistory(): void {
    this.exportTurnList.length = 0;
    this.exportTurnsById.clear();
  }

  upsertTurn(raw: unknown): SessionTurn {
    return this.upsertTurnRecord(raw);
  }

  private upsertTurnRecord(raw: unknown): MutableTurn {
    const record = asRecord(raw);
    const id = asString(record?.id);
    if (record === undefined || id === undefined) {
      throw new Error("session store: a turn payload needs an id");
    }

    let turn = this.turnsById.get(id);
    if (turn === undefined) {
      turn = { id, status: "inProgress", items: [], error: null, plan: null, startedAt: null, completedAt: null };
      this.turnsById.set(id, turn);
      this.turnList.push(turn);
    }

    turn.status = normalizeTurnStatus(asString(record.status));
    turn.startedAt = asNumber(record.startedAt) ?? turn.startedAt;
    turn.completedAt = asNumber(record.completedAt) ?? turn.completedAt;
    turn.error = parseTurnError(record.error) ?? turn.error;

    for (const item of asArray(record.items) ?? []) this.upsertItem(id, item);
    this.touch();
    return turn;
  }

  upsertItem(turnId: string, raw: unknown): SessionItem {
    const turn = this.turnsById.get(turnId);
    if (turn === undefined) {
      throw new Error(`session store: item for unknown turn ${turnId}`);
    }
    const item = parseItem(raw);
    if (item === undefined) {
      throw new Error("session store: an item payload needs an id");
    }

    const index = turn.items.findIndex((existing) => existing.id === item.id);
    const merged = index === -1 ? item : mergeItem(turn.items[index]!, item);
    if (index === -1) turn.items.push(merged);
    else turn.items[index] = merged;
    this.itemIndex.set(item.id, { turnId, item: merged });
    this.touch();
    return merged;
  }

  getTurn(turnId: string): SessionTurn | undefined {
    return this.turnsById.get(turnId);
  }

  getItem(itemId: string): { readonly turnId: string; readonly item: SessionItem } | undefined {
    return this.itemIndex.get(itemId);
  }

  appendAgentDelta(turnId: string, itemId: string, delta: string): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing !== undefined && existing.kind === "agentMessage") {
      return this.replaceItem(turnId, { ...existing, text: existing.text + delta, revision: existing.revision + 1 });
    }
    return this.upsertItem(turnId, { type: "agentMessage", id: itemId, text: delta });
  }

  /** Ensures a reasoning summary slot exists (protocol `summaryPartAdded`). */
  ensureReasoningSummaryPart(turnId: string, itemId: string, summaryIndex: number): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing === undefined || existing.kind !== "reasoning") {
      const summary = pad("", summaryIndex + 1);
      return this.upsertItem(turnId, { type: "reasoning", id: itemId, summary, content: [] });
    }
    if (summaryIndex < existing.summary.length) return existing;
    const summary = [...existing.summary, ...pad("", summaryIndex + 1 - existing.summary.length)];
    return this.replaceItem(turnId, { ...existing, summary, revision: existing.revision + 1 });
  }

  appendReasoningSummaryDelta(turnId: string, itemId: string, summaryIndex: number, delta: string): SessionItem {
    this.ensureReasoningSummaryPart(turnId, itemId, summaryIndex);
    const existing = this.itemIndex.get(itemId)!.item;
    if (existing.kind !== "reasoning") return existing;
    const summary = [...existing.summary];
    summary[summaryIndex] = (summary[summaryIndex] ?? "") + delta;
    return this.replaceItem(turnId, { ...existing, summary, revision: existing.revision + 1 });
  }

  appendReasoningTextDelta(turnId: string, itemId: string, contentIndex: number, delta: string): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing === undefined || existing.kind !== "reasoning") {
      return this.upsertItem(turnId, {
        type: "reasoning",
        id: itemId,
        summary: [],
        content: pad("", contentIndex + 1).map((_, index) => (index === contentIndex ? delta : "")),
      });
    }
    const content = [...existing.content];
    while (content.length <= contentIndex) content.push("");
    content[contentIndex] = (content[contentIndex] ?? "") + delta;
    return this.replaceItem(turnId, { ...existing, content, revision: existing.revision + 1 });
  }

  appendCommandOutputDelta(turnId: string, itemId: string, delta: string): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing !== undefined && existing.kind === "commandExecution") {
      return this.replaceItem(turnId, {
        ...existing,
        aggregatedOutput: existing.aggregatedOutput + delta,
        revision: existing.revision + 1,
      });
    }
    return this.upsertItem(turnId, {
      type: "commandExecution",
      id: itemId,
      command: "",
      status: "inProgress",
      aggregatedOutput: delta,
    });
  }

  /** `item/fileChange/patchUpdated` replaces the whole change list, it is not incremental. */
  applyPatchUpdated(turnId: string, itemId: string, changes: readonly unknown[]): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing === undefined || existing.kind !== "fileChange") {
      return this.upsertItem(turnId, { type: "fileChange", id: itemId, changes, status: "inProgress" });
    }
    return this.replaceItem(turnId, {
      ...existing,
      changes: parseFileChanges(changes),
      revision: existing.revision + 1,
    });
  }

  appendPlanDelta(turnId: string, itemId: string, delta: string): SessionItem {
    const existing = this.itemIndex.get(itemId)?.item;
    if (existing !== undefined && existing.kind === "plan") {
      return this.replaceItem(turnId, { ...existing, text: existing.text + delta, revision: existing.revision + 1 });
    }
    return this.upsertItem(turnId, { type: "plan", id: itemId, text: delta });
  }

  setTurnPlan(turnId: string, plan: readonly unknown[] | null): void {
    const turn = this.turnsById.get(turnId);
    if (turn === undefined) return;
    turn.plan = (plan ?? []).flatMap((raw) => {
      const step = asString(asRecord(raw)?.step);
      const status = asString(asRecord(raw)?.status);
      if (step === undefined) return [];
      return [{ step, status: status === "inProgress" || status === "completed" ? status : "pending" } satisfies SessionPlanStep];
    });
    this.touch();
  }

  addNotice(notice: SessionNotice): void {
    this.noticeList.push(notice);
    this.touch();
  }

  applyNotification(method: string, params: unknown): void {
    const record = asRecord(params) ?? {};
    const threadId = asString(record.threadId);
    if (threadId !== undefined) this.threadIdValue = threadId;

    switch (method) {
      case "turn/started":
      case "turn/completed":
        this.upsertTurn(record.turn);
        return;
      case "item/started":
      case "item/completed": {
        const turnId = asString(record.turnId);
        if (turnId !== undefined) this.upsertItem(turnId, record.item);
        return;
      }
      case "item/agentMessage/delta": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const delta = asString(record.delta);
        if (turnId !== undefined && itemId !== undefined && delta !== undefined) {
          this.appendAgentDelta(turnId, itemId, delta);
        }
        return;
      }
      case "item/reasoning/summaryPartAdded": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const summaryIndex = asNumber(record.summaryIndex);
        if (turnId !== undefined && itemId !== undefined && summaryIndex !== undefined) {
          this.ensureReasoningSummaryPart(turnId, itemId, summaryIndex);
        }
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const summaryIndex = asNumber(record.summaryIndex);
        const delta = asString(record.delta);
        if (turnId !== undefined && itemId !== undefined && summaryIndex !== undefined && delta !== undefined) {
          this.appendReasoningSummaryDelta(turnId, itemId, summaryIndex, delta);
        }
        return;
      }
      case "item/reasoning/textDelta": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const contentIndex = asNumber(record.contentIndex);
        const delta = asString(record.delta);
        if (turnId !== undefined && itemId !== undefined && contentIndex !== undefined && delta !== undefined) {
          this.appendReasoningTextDelta(turnId, itemId, contentIndex, delta);
        }
        return;
      }
      case "item/commandExecution/outputDelta": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const delta = asString(record.delta);
        if (turnId !== undefined && itemId !== undefined && delta !== undefined) {
          this.appendCommandOutputDelta(turnId, itemId, delta);
        }
        return;
      }
      case "item/fileChange/patchUpdated": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        if (turnId !== undefined && itemId !== undefined) {
          this.applyPatchUpdated(turnId, itemId, asArray(record.changes) ?? []);
        }
        return;
      }
      case "item/plan/delta": {
        const turnId = asString(record.turnId);
        const itemId = asString(record.itemId);
        const delta = asString(record.delta);
        if (turnId !== undefined && itemId !== undefined && delta !== undefined) {
          this.appendPlanDelta(turnId, itemId, delta);
        }
        return;
      }
      case "turn/plan/updated": {
        const turnId = asString(record.turnId);
        if (turnId !== undefined) this.setTurnPlan(turnId, asArray(record.plan) ?? []);
        return;
      }
      case "error": {
        const message = asString(asRecord(record.error)?.message) ?? "未知错误";
        const willRetry = record.willRetry === true;
        const turnId = asString(record.turnId) ?? null;
        if (!willRetry && turnId !== null) {
          const turn = this.turnsById.get(turnId);
          if (turn !== undefined) turn.error = parseTurnError(record.error) ?? { message, codexErrorInfo: null, additionalDetails: null };
        }
        this.addNotice({ kind: "error", text: message, turnId, willRetry });
        return;
      }
      case "warning": {
        const message = asString(record.message);
        if (message !== undefined) {
          this.addNotice({ kind: "warning", text: message, turnId: null, willRetry: null });
        }
        return;
      }
      case "thread/compacted": {
        this.addNotice({ kind: "compaction", text: "上下文已压缩（compacted）", turnId: null, willRetry: null });
        return;
      }
      default:
        return;
    }
  }

  private replaceItem(turnId: string, item: SessionItem): SessionItem {
    const turn = this.turnsById.get(turnId);
    if (turn === undefined) throw new Error(`session store: item for unknown turn ${turnId}`);
    const index = turn.items.findIndex((existing) => existing.id === item.id);
    if (index === -1) turn.items.push(item);
    else turn.items[index] = item;
    this.itemIndex.set(item.id, { turnId, item });
    this.touch();
    return item;
  }

  private touch(): void {
    this.revisionValue += 1;
  }
}

interface MutableTurn {
  readonly id: string;
  status: TurnStatus;
  items: SessionItem[];
  error: SessionTurnError | null;
  plan: SessionPlanStep[] | null;
  startedAt: number | null;
  completedAt: number | null;
}

/** Derives a settled display status from the item's own status plus its owning turn. */
export function itemDisplayStatus(turn: SessionTurn, item: SessionItem): ItemDisplayStatus {
  const own = itemOwnStatus(item);
  if (own === "completed" || own === "failed" || own === "declined") return own;

  if (turn.status === "interrupted") {
    const unfinished = own === "inProgress" || (own === undefined && item.completedAtMs === null);
    return unfinished ? "interrupted" : "completed";
  }
  if (turn.status === "failed") return "failed";
  if (turn.status === "completed") return "completed";
  return own ?? "inProgress";
}

/** True when the turn can no longer change (history pages are settled). */
export function isTerminalTurn(turn: SessionTurn): boolean {
  return TERMINAL_TURN_STATUSES.includes(turn.status);
}

function pad(value: string, length: number): string[] {
  return Array.from({ length: Math.max(0, length) }, () => value);
}

export function parseFileChanges(changes: readonly unknown[]): FileUpdate[] {
  return changes.flatMap((change) => {
    const patch = asRecord(change);
    const path = asString(patch?.path);
    if (path === undefined) return [];
    const kindRecord = asRecord(patch?.kind);
    const kindType = asString(kindRecord?.type);
    return [
      {
        path,
        kind: kindType === "add" || kindType === "delete" ? kindType : "update",
        movePath: asString(kindRecord?.move_path) ?? null,
        diff: asString(patch?.diff) ?? "",
      } satisfies FileUpdate,
    ];
  });
}

/**
 * Preserves delta-derived content when an authoritative `item/completed` payload has no
 * field for it (the protocol's completion payload is not guaranteed to repeat every chunk).
 */
function mergeItem(existing: SessionItem, next: SessionItem): SessionItem {
  if (existing.kind !== next.kind) return next;
  switch (next.kind) {
    case "reasoning": {
      const summary = mergeSlots(existing.kind === "reasoning" ? existing.summary : [], next.summary);
      const content = mergeSlots(existing.kind === "reasoning" ? existing.content : [], next.content);
      return { ...next, summary, content, revision: existing.revision + 1 };
    }
    case "commandExecution": {
      const previous = existing.kind === "commandExecution" ? existing : undefined;
      return {
        ...next,
        aggregatedOutput: next.aggregatedOutput !== "" ? next.aggregatedOutput : (previous?.aggregatedOutput ?? ""),
        revision: existing.revision + 1,
      };
    }
    case "fileChange": {
      const previous = existing.kind === "fileChange" ? existing : undefined;
      return {
        ...next,
        changes: next.changes.length > 0 ? next.changes : (previous?.changes ?? []),
        revision: existing.revision + 1,
      };
    }
    case "mcpToolCall": {
      const previous = existing.kind === "mcpToolCall" ? existing : undefined;
      return {
        ...next,
        result: next.result ?? previous?.result ?? null,
        error: next.error ?? previous?.error ?? null,
        revision: existing.revision + 1,
      };
    }
    case "webSearch": {
      const previous = existing.kind === "webSearch" ? existing : undefined;
      return {
        ...next,
        results: next.results ?? previous?.results ?? null,
        revision: existing.revision + 1,
      };
    }
    case "plan": {
      const previous = existing.kind === "plan" ? existing : undefined;
      return {
        ...next,
        text: next.text !== "" ? next.text : (previous?.text ?? ""),
        revision: existing.revision + 1,
      };
    }
    case "userMessage": {
      const previous = existing.kind === "userMessage" ? existing : undefined;
      return {
        ...next,
        images: next.images.length > 0 ? next.images : (previous?.images ?? []),
        revision: existing.revision + 1,
      };
    }
    default:
      return { ...next, revision: existing.revision + 1 };
  }
}

/** Applies a wire turn payload to a detached (export-only) turn without touching the indexes. */
function applyDetachedTurnRecord(turn: MutableTurn, record: Readonly<Record<string, unknown>>): void {
  turn.status = normalizeTurnStatus(asString(record.status));
  turn.startedAt = asNumber(record.startedAt) ?? turn.startedAt;
  turn.completedAt = asNumber(record.completedAt) ?? turn.completedAt;
  turn.error = parseTurnError(record.error) ?? turn.error;
  if (Array.isArray(record.plan)) {
    turn.plan = (record.plan as readonly unknown[]).flatMap((raw) => {
      const step = asString(asRecord(raw)?.step);
      if (step === undefined) return [];
      const status = asString(asRecord(raw)?.status);
      return [{ step, status: status === "inProgress" || status === "completed" ? status : "pending" } satisfies SessionPlanStep];
    });
  }

  for (const raw of asArray(record.items) ?? []) {
    const item = parseItem(raw);
    if (item === undefined) continue;
    const index = turn.items.findIndex((existing) => existing.id === item.id);
    if (index === -1) turn.items.push(item);
    else turn.items[index] = mergeItem(turn.items[index]!, item);
  }
}

function mergeSlots(previous: readonly string[], next: readonly string[]): string[] {
  const length = Math.max(previous.length, next.length);
  return Array.from({ length }, (_, index) => {
    const incoming = next[index] ?? "";
    return incoming !== "" ? incoming : (previous[index] ?? "");
  });
}

function itemOwnStatus(item: SessionItem): "inProgress" | "completed" | "failed" | "declined" | undefined {
  switch (item.kind) {
    case "commandExecution":
    case "fileChange":
      return item.status;
    case "mcpToolCall":
      return item.status;
    default:
      return undefined;
  }
}

function parseItem(raw: unknown): SessionItem | undefined {
  const record = asRecord(raw);
  const id = asString(record?.id);
  if (record === undefined || id === undefined) return undefined;

  const base = {
    id,
    revision: 1,
    startedAtMs: asNumber(record.startedAtMs) ?? null,
    completedAtMs: asNumber(record.completedAtMs) ?? null,
  };
  const type = asString(record.type) ?? "unknown";

  switch (type) {
    case "userMessage": {
      const parts = asArray(record.content) ?? [];
      const text = parts.map((part) => asString(asRecord(part)?.text) ?? "").join("");
      const images = parts
        .map((part) => asRecord(part))
        .filter((part) => asString(part?.type) === "localImage")
        .map((part) => asString(part?.path))
        .filter((path): path is string => path !== undefined);
      return { ...base, kind: "userMessage", clientId: asString(record.clientId) ?? null, text, images };
    }
    case "agentMessage":
      return { ...base, kind: "agentMessage", text: asString(record.text) ?? "", phase: asString(record.phase) ?? null };
    case "reasoning":
      return {
        ...base,
        kind: "reasoning",
        summary: (asArray(record.summary) ?? []).map((entry) => asString(entry) ?? ""),
        content: (asArray(record.content) ?? []).map((entry) => asString(entry) ?? ""),
      };
    case "commandExecution":
      return {
        ...base,
        kind: "commandExecution",
        command: asString(record.command) ?? "",
        cwd: asString(record.cwd) ?? null,
        status: normalizeCommandStatus(asString(record.status)),
        aggregatedOutput: asString(record.aggregatedOutput) ?? "",
        exitCode: asNumber(record.exitCode) ?? null,
        durationMs: asNumber(record.durationMs) ?? null,
      };
    case "fileChange":
      return {
        ...base,
        kind: "fileChange",
        changes: parseFileChanges(asArray(record.changes) ?? []),
        status: normalizeCommandStatus(asString(record.status)),
      };
    case "mcpToolCall":
      return {
        ...base,
        kind: "mcpToolCall",
        server: asString(record.server) ?? "",
        tool: asString(record.tool) ?? "",
        status: normalizeMcpStatus(asString(record.status)),
        arguments: record.arguments,
        result: record.result,
        error: parseTurnError(record.error) ?? null,
        durationMs: asNumber(record.durationMs) ?? null,
      };
    case "webSearch":
      return {
        ...base,
        kind: "webSearch",
        query: asString(record.query) ?? "",
        action: record.action,
        results: asArray(record.results) ?? null,
      };
    case "plan":
      return { ...base, kind: "plan", text: asString(record.text) ?? "" };
    case "contextCompaction":
      return { ...base, kind: "contextCompaction" };
    default:
      return { ...base, kind: "other", itemType: type, raw: record };
  }
}

function parseTurnError(raw: unknown): SessionTurnError | undefined {
  const record = asRecord(raw);
  const message = asString(record?.message);
  if (record === undefined || message === undefined) return undefined;
  return {
    message,
    codexErrorInfo: record.codexErrorInfo ?? null,
    additionalDetails: asString(record.additionalDetails) ?? null,
  };
}

function normalizeHistoryMode(value: string | null | undefined): SessionHistoryMode | null {
  return value === "paginated" || value === "legacy" ? value : null;
}

function normalizeTurnStatus(value: string | undefined): TurnStatus {
  return value === "completed" || value === "interrupted" || value === "failed" ? value : "inProgress";
}

function normalizeCommandStatus(value: string | undefined): "inProgress" | "completed" | "failed" | "declined" {
  return value === "completed" || value === "failed" || value === "declined" ? value : "inProgress";
}

function normalizeMcpStatus(value: string | undefined): "inProgress" | "completed" | "failed" {
  return value === "completed" || value === "failed" ? value : "inProgress";
}
