import {
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";

import { parseThreadListRow, type ThreadSummary } from "../../backend/history-pager.js";
import { asArray, asRecord } from "../../protocol/parse.js";
import { type Palette, defaultPalette, dim } from "../../render/styles.js";
import { shortenPath } from "../footer.js";

/**
 * Centered `/resume` modal (the `/resume` ticket's selector, spec §3.2).
 *
 * - `thread/list { sortKey: "updated_at", sortDirection: "desc", limit: 20, archived: false,
 *   useStateDbOnly: true }`, plus `cwd` in current-directory mode (the default).
 * - A toggle switches to all directories (no `cwd`); local filtering runs on `preview`.
 * - Selecting the last loaded row fetches `nextCursor` with the same base params plus the
 *   cursor passed through verbatim.
 * - Each row is two lines: truncated `preview` + relative update time, then a dim shortened
 *   `cwd`. Esc closes and never selects, leaving the current session untouched.
 *
 * The component only renders and issues `thread/list`; restoring the selected thread is the
 * app's job, which is what keeps Esc side-effect free.
 */

export type PickerThread = ThreadSummary;

export interface ThreadListPort {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface SessionPickerOptions {
  port: ThreadListPort;
  cwd: string;
  /** Milliseconds; injected for deterministic relative times. */
  now: () => number;
  homeDir?: string;
  /** Terminal rows, read lazily so a resize is reflected on the next frame. */
  getRows?: () => number;
  onSelect: (thread: PickerThread) => void;
  onClose: () => void;
  requestRender: () => void;
  palette?: Palette;
}

export type DirectoryMode = "current" | "all";

const PAGE_LIMIT = 20;

export class SessionPicker implements Component {
  private readonly port: ThreadListPort;
  private readonly cwd: string;
  private readonly now: () => number;
  private readonly homeDir: string;
  private readonly getRows: () => number;
  private readonly onSelect: (thread: PickerThread) => void;
  private readonly onClose: () => void;
  private readonly requestRender: () => void;
  private readonly palette: Palette;

  private modeValue: DirectoryMode = "current";
  private filterValue = "";
  private rows: PickerThread[] = [];
  private nextCursorValue: string | null = null;
  private selected = 0;
  private loading = false;
  private pageLoading = false;
  private errorMessage: string | null = null;
  private generation = 0;
  private stateRevision = 0;
  private cache: { width: number; revision: number; lines: readonly string[] } | undefined;

  constructor(options: SessionPickerOptions) {
    this.port = options.port;
    this.cwd = options.cwd;
    this.now = options.now;
    this.homeDir = options.homeDir ?? "";
    this.getRows = options.getRows ?? (() => 30);
    this.onSelect = options.onSelect;
    this.onClose = options.onClose;
    this.requestRender = options.requestRender;
    this.palette = options.palette ?? defaultPalette;
  }

  get directoryMode(): DirectoryMode {
    return this.modeValue;
  }

  get filter(): string {
    return this.filterValue;
  }

  get threads(): readonly PickerThread[] {
    return this.rows;
  }

  get nextCursor(): string | null {
    return this.nextCursorValue;
  }

  get selectedThread(): PickerThread | undefined {
    return this.visibleRows[this.selected];
  }

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache?.width === effectiveWidth && this.cache.revision === this.stateRevision) {
      return this.cache.lines;
    }
    const lines = this.build(effectiveWidth);
    this.cache = { width: effectiveWidth, revision: this.stateRevision, lines };
    return lines;
  }

  /** Loads (or reloads) the first page for the current directory mode. */
  async load(): Promise<void> {
    const generation = ++this.generation;
    this.loading = true;
    this.pageLoading = false;
    this.rows = [];
    this.nextCursorValue = null;
    this.selected = 0;
    this.errorMessage = null;
    this.touch();

    try {
      const response = await this.port.request("thread/list", this.listParams());
      if (generation !== this.generation) return;
      this.applyPage(response, true);
    } catch (error) {
      if (generation !== this.generation) return;
      this.errorMessage = messageOf(error);
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.touch();
      }
    }
  }

  /** Fetches the next page with the cursor verbatim; safe to call while a page is loading. */
  async loadNextPage(): Promise<void> {
    if (this.loading || this.pageLoading || this.nextCursorValue === null) return;
    const generation = this.generation;
    const cursor = this.nextCursorValue;
    this.pageLoading = true;
    this.touch();

    try {
      const response = await this.port.request("thread/list", this.listParams(cursor));
      if (generation !== this.generation) return;
      this.applyPage(response, false);
    } catch (error) {
      if (generation === this.generation) this.errorMessage = messageOf(error);
    } finally {
      if (generation === this.generation) {
        this.pageLoading = false;
        this.touch();
      }
    }
  }

  handleInput(data: string): void {
    if (data === "\x1b") {
      this.onClose();
      return;
    }
    if (data === "\t") {
      this.modeValue = this.modeValue === "current" ? "all" : "current";
      void this.load();
      return;
    }
    if (data === "\x1b[A") {
      this.moveSelection(-1);
      return;
    }
    if (data === "\x1b[B") {
      this.moveSelection(1);
      return;
    }
    if (data === "\x1b[5~") {
      this.moveSelection(-this.pageSize());
      return;
    }
    if (data === "\x1b[6~") {
      this.moveSelection(this.pageSize());
      return;
    }
    if (data === "\r" || data === "\n") {
      const thread = this.selectedThread;
      if (thread !== undefined) this.onSelect(thread);
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      if (this.filterValue !== "") {
        this.filterValue = this.filterValue.slice(0, -1);
        this.selected = 0;
        this.touch();
      }
      return;
    }
    const pasted = extractPaste(data);
    if (pasted !== undefined) {
      this.appendFilter(pasted);
      return;
    }
    if (data.length > 0 && !data.startsWith("\x1b")) {
      this.appendFilter(data);
    }
  }

  private get visibleRows(): PickerThread[] {
    const needle = this.filterValue.trim().toLowerCase();
    if (needle === "") return this.rows;
    return this.rows.filter((thread) => thread.preview.toLowerCase().includes(needle));
  }

  private listParams(cursor?: string): Record<string, unknown> {
    return {
      sortKey: "updated_at",
      sortDirection: "desc",
      limit: PAGE_LIMIT,
      archived: false,
      useStateDbOnly: true,
      ...(this.modeValue === "current" ? { cwd: this.cwd } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    };
  }

  private applyPage(response: unknown, replace: boolean): void {
    const record = asRecord(response) ?? {};
    const parsed = (asArray(record.data) ?? []).flatMap((row) => {
      const thread = parseThreadListRow(row);
      return thread === undefined ? [] : [thread];
    });
    this.rows = replace ? parsed : [...this.rows, ...parsed];
    this.nextCursorValue = typeof record.nextCursor === "string" ? record.nextCursor : null;
    if (this.selected >= this.visibleRows.length) this.selected = Math.max(0, this.visibleRows.length - 1);
    this.touch();
  }

  private appendFilter(text: string): void {
    if (text === "") return;
    this.filterValue += text;
    this.selected = 0;
    this.touch();
  }

  private moveSelection(delta: number): void {
    const total = this.visibleRows.length;
    if (total === 0) return;
    this.selected = clamp(this.selected + delta, 0, total - 1);
    this.touch();
    if (this.selected >= total - 1 && this.nextCursorValue !== null) {
      void this.loadNextPage();
    }
  }

  private pageSize(): number {
    return Math.max(1, Math.floor(this.bodyThreadCapacity()));
  }

  private build(width: number): readonly string[] {
    const inner = Math.max(1, width - 2);
    const margin = this.palette.border("│");
    const content = (text: string): string => `${margin}${truncateToWidth(text, inner, "", true)}${margin}`;

    const lines: string[] = [this.topBorder(inner)];
    lines.push(content(this.headerLine(inner)));
    lines.push(this.palette.border("├" + "─".repeat(inner) + "┤"));

    const visible = this.visibleRows;
    if (this.errorMessage !== null) {
      lines.push(content(this.palette.error(`加载会话失败：${this.errorMessage}`)));
    } else if (this.loading && visible.length === 0) {
      lines.push(content(dim("正在加载会话…")));
    } else if (visible.length === 0) {
      lines.push(content(dim(this.filterValue === "" ? "当前目录还没有历史会话" : "没有匹配的会话")));
    } else {
      const capacity = this.bodyThreadCapacity();
      const offset = this.windowOffset(capacity);
      for (const thread of visible.slice(offset, offset + capacity)) {
        lines.push(content(this.previewLine(thread, visible.indexOf(thread) === this.selected, inner)));
        lines.push(content(this.cwdLine(thread, inner)));
      }
    }

    if (this.pageLoading) lines.push(content(dim("… 正在加载更多")));
    lines.push(this.bottomBorder(inner));
    return lines;
  }

  private topBorder(inner: number): string {
    const label = `${this.palette.accent(" 恢复会话")}${dim(` · ${this.modeValue === "current" ? "当前目录" : "全部目录"}`)} `;
    const labelWidth = visibleWidth(label);
    if (labelWidth >= inner) {
      return this.palette.border("╭") + truncateToWidth(label, inner, "…", true) + this.palette.border("╮");
    }
    return (
      this.palette.border("╭") + label + this.palette.border("─".repeat(inner - labelWidth) + "╮")
    );
  }

  private headerLine(inner: number): string {
    const current = this.modeValue === "current" ? this.palette.accent("[当前目录]") : dim("当前目录");
    const all = this.modeValue === "all" ? this.palette.accent("[全部目录]") : dim("全部目录");
    const filter =
      this.filterValue === ""
        ? dim("筛选: 输入以过滤 preview")
        : `筛选: ${this.filterValue}${this.palette.accent("▏")}`;
    return truncateToWidth(` ${current} ${all}   ${filter}`, inner, "", true);
  }

  private previewLine(thread: PickerThread, selected: boolean, inner: number): string {
    const marker = selected ? this.palette.accent("▸ ") : "  ";
    const relative = dim(formatRelativeTime(thread.updatedAt, this.now()));
    const available = Math.max(1, inner - 2 - visibleWidth(relative) - 1);
    const preview = truncateToWidth(thread.preview === "" ? "(空会话)" : thread.preview, available, "…", false);
    const padding = Math.max(1, inner - 2 - visibleWidth(preview) - visibleWidth(relative));
    return `${marker}${preview}${" ".repeat(padding)}${relative}`;
  }

  private cwdLine(thread: PickerThread, inner: number): string {
    const shortened = shortenPath(thread.cwd, this.homeDir, Math.max(4, inner - 2));
    return `  ${dim(shortened)}`;
  }

  private bottomBorder(inner: number): string {
    const hints = dim(" ↑↓ 选择 · Enter 恢复 · Tab 切换目录 · Esc 取消 ");
    const hintsWidth = visibleWidth(hints);
    if (hintsWidth >= inner) {
      return this.palette.border("╰") + truncateToWidth(hints, inner, "…", true) + this.palette.border("╯");
    }
    return this.palette.border("╰") + hints + this.palette.border("─".repeat(inner - hintsWidth) + "╯");
  }

  private bodyThreadCapacity(): number {
    // A terminal that cannot report its height yields `undefined`/NaN: `Math.max` propagates
    // NaN and `slice(0, NaN)` renders an empty list, so clamp to the 30-row default first.
    const rows = this.getRows();
    const safeRows = Number.isFinite(rows) ? rows : 30;
    return Math.max(1, Math.floor(Math.max(4, safeRows - 6) / 2));
  }

  private windowOffset(capacity: number): number {
    const total = this.visibleRows.length;
    const maxOffset = Math.max(0, total - capacity);
    return clamp(this.selected - capacity + 1, 0, maxOffset);
  }

  private touch(): void {
    this.stateRevision += 1;
    this.cache = undefined;
    this.requestRender();
  }
}

/** `3m 前` / `5h 前` / `昨天` / `3天 前` / `YYYY-MM-DD`. */
export function formatRelativeTime(updatedAtSeconds: number, nowMs: number): string {
  const deltaMs = nowMs - updatedAtSeconds * 1_000;
  if (!Number.isFinite(deltaMs)) return "";
  if (deltaMs < 60_000) return "刚刚";

  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m 前`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h 前`;
  if (hours < 48) return "昨天";

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}天 前`;

  const date = new Date(updatedAtSeconds * 1_000);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function extractPaste(data: string): string | undefined {
  if (!data.startsWith("\x1b[200~")) return undefined;
  const end = data.indexOf("\x1b[201~");
  if (end === -1) return undefined;
  return data.slice("\x1b[200~".length, end);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
