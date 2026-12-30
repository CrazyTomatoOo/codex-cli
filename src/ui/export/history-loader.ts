import { asArray, asRecord } from "../../protocol/parse.js";
import { SessionStore, type SessionTurn } from "../../backend/session-store.js";

/**
 * Pre-export history loading (`search-and-export.md` §3.2).
 *
 * `/export` must archive the whole conversation, but the timeline only holds the pages the user
 * scrolled through. This loader walks the remaining history **in the data layer**
 * (`thread/turns/list`, `limit: 20`, cursor verbatim, strictly one request in flight) and hands
 * each page to `SessionStore.prependExportHistory`, which merges it by `turn.id`/`item.id`
 * without mounting it. Consequences, by design:
 *
 * - the visible timeline and the scroll position never change;
 * - the store's own `nextCursor` (upward paging) is untouched;
 * - a failure never yields a silently truncated file: the caller gets `partial` plus the turns
 *   it did load, and asks the user to retry, accept with a warning, or cancel.
 */

export const EXPORT_HISTORY_PAGE_LIMIT = 20;

export interface ExportHistoryPort {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface ExportHistoryLoaderOptions {
  readonly port: ExportHistoryPort;
  readonly store: SessionStore;
  /** Page size; the spec fixes it at 20. */
  readonly pageLimit?: number;
  /** Called after every merged page with the cumulative number of fetched turns. */
  readonly onProgress?: (fetchedTurns: number) => void;
}

export type ExportHistoryOutcome =
  | { readonly kind: "complete"; readonly turns: readonly SessionTurn[]; readonly fetchedTurns: number }
  | { readonly kind: "already-complete"; readonly turns: readonly SessionTurn[]; readonly fetchedTurns: 0 }
  | {
      readonly kind: "partial";
      readonly turns: readonly SessionTurn[];
      readonly fetchedTurns: number;
      readonly message: string;
    }
  | { readonly kind: "cancelled"; readonly turns: readonly SessionTurn[]; readonly fetchedTurns: number };

export class ExportHistoryLoader {
  private readonly port: ExportHistoryPort;
  private readonly store: SessionStore;
  private readonly pageLimit: number;
  private readonly onProgress: (fetchedTurns: number) => void;
  private cancelled = false;

  constructor(options: ExportHistoryLoaderOptions) {
    this.port = options.port;
    this.store = options.store;
    this.pageLimit = options.pageLimit ?? EXPORT_HISTORY_PAGE_LIMIT;
    this.onProgress = options.onProgress ?? (() => {});
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Cooperative cancel: checked between pages, never mid-request. */
  cancel(): void {
    this.cancelled = true;
  }

  async loadRemaining(): Promise<ExportHistoryOutcome> {
    const threadId = this.store.threadId;
    let cursor = this.store.nextCursor;
    if (cursor === null || threadId === null) {
      return { kind: "already-complete", turns: this.store.exportTurns, fetchedTurns: 0 };
    }

    let fetchedTurns = 0;
    while (cursor !== null) {
      if (this.cancelled) return { kind: "cancelled", turns: this.store.exportTurns, fetchedTurns };

      let page: PageShape;
      try {
        page = await this.fetchPage({ threadId, cursor, limit: this.pageLimit });
      } catch (error) {
        return {
          kind: "partial",
          turns: this.store.exportTurns,
          fetchedTurns,
          message: `拉取更早历史失败：${messageOf(error)}`,
        };
      }

      this.store.prependExportHistory(page.turns);
      fetchedTurns += page.turns.length;
      cursor = page.nextCursor;
      this.onProgress(fetchedTurns);
    }

    if (this.cancelled) return { kind: "cancelled", turns: this.store.exportTurns, fetchedTurns };
    return { kind: "complete", turns: this.store.exportTurns, fetchedTurns };
  }

  private async fetchPage(params: {
    threadId: string;
    cursor: string;
    limit: number;
  }): Promise<PageShape> {
    const response = await this.port.request<unknown>("thread/turns/list", {
      threadId: params.threadId,
      cursor: params.cursor,
      limit: params.limit,
      sortDirection: "desc",
      itemsView: "full",
    });
    const record = asRecord(response) ?? {};
    const descending = asArray(record.data) ?? [];
    // The wire page is newest-first; the data layer is oldest-first.
    const turns = descending.map((entry) => asRecord(entry) ?? {}).reverse();
    const rawCursor = record.nextCursor;
    return { turns, nextCursor: typeof rawCursor === "string" ? rawCursor : null };
  }
}

interface PageShape {
  readonly turns: readonly Record<string, unknown>[];
  readonly nextCursor: string | null;
}

export function exportProgressMessage(fetchedTurns: number): string {
  return `正在加载完整历史用于导出（已拉取 ${String(fetchedTurns)} 轮）…`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}