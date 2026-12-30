/**
 * History restore and backwards paging for `/resume`.
 *
 * Owns the network sequence only; `SessionStore` owns the data and the UI owns rendering.
 * The frozen contract (`docs/spec/lifecycle-and-resume.md` §4):
 *
 * 1. `thread/resume { threadId, excludeTurns: true }` — never the full-history hydration.
 * 2. `thread/turns/list { threadId, limit: 5, sortDirection: "desc", itemsView: "full" }`.
 *    The descending page is reversed **locally**; the cursor is opaque and passed through
 *    verbatim (`null` means there is no older page).
 *
 * Upward paging is strictly serial: at most one request in flight, and a failed request keeps
 * the cursor untouched so the caller can offer `[重试加载]`. Read-only browsing never calls
 * `thread/resume`; it pages directly from the store.
 */

import { asArray, asRecord, asString } from "../protocol/parse.js";
import { RpcError } from "../protocol/rpc-client.js";
import type { ThreadStartInfo } from "./backend.js";
import { SessionStore, type SessionHistoryMode, type SessionTurn } from "./session-store.js";

export interface HistoryPort {
  /** `thread/resume` with `excludeTurns: true`; updates the backend's active thread. */
  resumeThread(threadId: string, options?: { modelProvider?: string | null }): Promise<ThreadStartInfo>;
  /** Escape hatch for `thread/turns/list`. */
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface HistoryPagerOptions {
  port: HistoryPort;
  store: SessionStore;
  /** Page size for the first and every older page. Fixed by the spec at 5. */
  pageLimit?: number;
}

export interface RestoreOptions {
  /** Read-only browsing never calls `thread/resume`. */
  readOnly?: boolean;
  /** The thread was just created by `thread/fork`; it is already loaded, skip resume. */
  skipResume?: boolean;
  /** Provider to retry with after a `modelProviderMismatch` (sent explicitly). */
  modelProvider?: string | null;
  /** Known history mode, from `thread/list`; used when read-only skips the resume. */
  historyMode?: string | null;
}

export type RestoreOutcome =
  | { readonly kind: "restored"; readonly thread: ThreadStartInfo | null; readonly nextCursor: string | null }
  | { readonly kind: "writer-conflict"; readonly message: string }
  | { readonly kind: "provider-mismatch"; readonly message: string }
  | { readonly kind: "legacy-unsupported"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export type OlderPageOutcome =
  | { readonly kind: "page"; readonly turns: readonly SessionTurn[]; readonly nextCursor: string | null }
  | { readonly kind: "no-more" }
  | { readonly kind: "busy" }
  | { readonly kind: "legacy-unsupported"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export const HISTORY_PAGE_LIMIT = 5;

export const LEGACY_PAGING_MESSAGE =
  "该旧格式会话无法直接分页，建议分叉为新会话继续（/fork · thread/fork）";

/** The narrow seam the timeline needs for upward paging (also satisfied by test doubles). */
export interface OlderPageSource {
  readonly canLoadOlder: boolean;
  loadOlderPage(options?: { readonly limit?: number }): Promise<OlderPageOutcome>;
}

export class HistoryPager implements OlderPageSource {
  private readonly port: HistoryPort;
  private readonly store: SessionStore;
  private readonly pageLimit: number;
  private inFlight = false;
  private generation = 0;

  constructor(options: HistoryPagerOptions) {
    this.port = options.port;
    this.store = options.store;
    this.pageLimit = options.pageLimit ?? HISTORY_PAGE_LIMIT;
  }

  get busy(): boolean {
    return this.inFlight;
  }

  get canLoadOlder(): boolean {
    return !this.inFlight && this.store.nextCursor !== null;
  }

  /**
   * Two-step writable restore, or direct paging for read-only browsing. Replaces the loaded
   * history on success; on any failure the previous history is left untouched.
   */
  async restore(threadId: string, options: RestoreOptions = {}): Promise<RestoreOutcome> {
    const generation = ++this.generation;
    const readOnly = options.readOnly === true;
    const needsResume = !readOnly && options.skipResume !== true;

    try {
      let info: ThreadStartInfo | null = null;
      let historyMode: SessionHistoryMode | null =
        options.historyMode === "legacy" || options.historyMode === "paginated" ? options.historyMode : null;

      if (needsResume) {
        info = await this.port.resumeThread(
          threadId,
          options.modelProvider === undefined || options.modelProvider === null
            ? undefined
            : { modelProvider: options.modelProvider },
        );
        if (generation !== this.generation) return stale();
        historyMode =
          info.historyMode === "legacy" || info.historyMode === "paginated" ? info.historyMode : historyMode;
      }

      const page = await this.fetchPage({
        threadId,
        limit: this.pageLimit,
        sortDirection: "desc",
        itemsView: "full",
      });
      if (generation !== this.generation) return stale();

      // Only mutate the store once both steps succeeded: a writer/provider conflict must
      // leave the current session's data exactly as it was.
      this.store.setThread({
        threadId,
        historyMode,
        mode: readOnly ? "read-only" : "writable",
      });
      this.store.replaceHistory(page.turns, page.nextCursor);
      return { kind: "restored", thread: info, nextCursor: page.nextCursor };
    } catch (error) {
      if (generation !== this.generation) return stale();
      return classifyFailure(error);
    }
  }

  /**
   * Loads the next older page. The cursor is read from and written back to the store
   * verbatim; a failure leaves it unchanged so a retry asks for the same page.
   * `options.limit` overrides the page size for one call (`/search-full` expands by 10 turns).
   */
  async loadOlderPage(options: { readonly limit?: number } = {}): Promise<OlderPageOutcome> {
    if (this.inFlight) return { kind: "busy" };
    const cursor = this.store.nextCursor;
    const threadId = this.store.threadId;
    if (cursor === null || threadId === null) return { kind: "no-more" };

    this.inFlight = true;
    try {
      const page = await this.fetchPage({
        threadId,
        cursor,
        limit: options.limit ?? this.pageLimit,
        sortDirection: "desc",
        itemsView: "full",
      });
      this.store.prependHistory(page.turns, page.nextCursor);
      return { kind: "page", turns: this.store.turns, nextCursor: page.nextCursor };
    } catch (error) {
      if (isUnsupportedPagingError(error)) {
        return { kind: "legacy-unsupported", message: LEGACY_PAGING_MESSAGE };
      }
      return { kind: "error", message: `加载更早历史失败：${messageOf(error)}` };
    } finally {
      this.inFlight = false;
    }
  }

  /** Drops any in-flight restore's effect; used when the user switches sessions again. */
  abandon(): void {
    this.generation += 1;
  }

  private async fetchPage(params: {
    threadId: string;
    cursor?: string;
    limit: number;
    sortDirection: "desc";
    itemsView: "full";
  }): Promise<{ turns: Record<string, unknown>[]; nextCursor: string | null }> {
    const response = await this.port.request<unknown>("thread/turns/list", params);
    const record = asRecord(response) ?? {};
    const descending = asArray(record.data) ?? [];
    // The wire page is newest-first; the timeline is oldest-first.
    const turns = descending.map((entry) => asRecord(entry) ?? {}).reverse();
    const rawCursor = record.nextCursor;
    return { turns, nextCursor: typeof rawCursor === "string" ? rawCursor : null };
  }
}

function classifyFailure(error: unknown): RestoreOutcome {
  const info = errorInfo(error);
  if (info.code === -32600 && /already has an active writer/i.test(info.message)) {
    return { kind: "writer-conflict", message: info.message };
  }
  if (asRecord(info.data)?.type === "modelProviderMismatch") {
    return { kind: "provider-mismatch", message: info.message };
  }
  if (isUnsupportedPagingError(error)) {
    return { kind: "legacy-unsupported", message: LEGACY_PAGING_MESSAGE };
  }
  return { kind: "error", message: `恢复会话失败：${info.message}` };
}

function isUnsupportedPagingError(error: unknown): boolean {
  const info = errorInfo(error);
  if (info.code === -32601) return true;
  return info.code === -32600 && /thread not loaded|no rollout found/i.test(info.message);
}

function errorInfo(error: unknown): { code: number | undefined; message: string; data: unknown } {
  if (error instanceof RpcError) return { code: error.code, message: error.message, data: error.data };
  if (error instanceof Error) {
    const candidate = error as Error & { code?: unknown; data?: unknown };
    return {
      code: typeof candidate.code === "number" ? candidate.code : undefined,
      message: candidate.message,
      data: candidate.data,
    };
  }
  return { code: undefined, message: String(error), data: undefined };
}

function stale(): RestoreOutcome {
  return { kind: "error", message: "恢复会话已取消" };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One row of the `/resume` selector, parsed leniently from `thread/list`. */
export interface ThreadSummary {
  readonly threadId: string;
  readonly preview: string;
  readonly cwd: string;
  /** Unix timestamp in **seconds** (the protocol's `Thread.updatedAt`). */
  readonly updatedAt: number;
  readonly modelProvider: string | null;
  readonly model: string | null;
  readonly historyMode: string | null;
}

/** Reads a `thread/list` row leniently; also used by the picker for its row model. */
export function parseThreadListRow(raw: unknown): ThreadSummary | undefined {
  const record = asRecord(raw);
  const threadId = asString(record?.id);
  if (record === undefined || threadId === undefined) return undefined;
  const updatedAt = typeof record.updatedAt === "number" ? record.updatedAt : 0;
  return {
    threadId,
    preview: asString(record.preview) ?? "",
    cwd: asString(record.cwd) ?? "",
    updatedAt,
    modelProvider: asString(record.modelProvider) ?? null,
    model: asString(record.model) ?? null,
    historyMode: asString(record.historyMode) ?? null,
  };
}