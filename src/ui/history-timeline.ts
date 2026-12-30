import {
  Markdown,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { OlderPageSource } from "../backend/history-pager.js";
import {
  SessionStore,
  itemDisplayStatus,
  type FileUpdate,
  type SessionItem,
  type SessionTurn,
} from "../backend/session-store.js";
import { BUILTIN_PALETTES, createMarkdownThemeFrom, createTheme, type Theme } from "../render/palette.js";
import { createHighlightCode } from "../render/highlight.js";
import { dim } from "../render/styles.js";
import { createCardContext, type CardContext } from "./cards/base-card.js";
import { CommandCard, type CommandStatus } from "./cards/command.js";
import { ErrorCard } from "./cards/error.js";
import { ImageCard, type ImageViewerSource } from "./cards/image.js";
import { McpCard } from "./cards/mcp.js";
import { NoticeCard } from "./cards/notice-line.js";
import { PlanCard, PlanTextCard } from "./cards/plan.js";
import { ReasoningCard } from "./cards/reasoning.js";
import { UserMessageCard } from "./cards/user-message.js";
import { WebSearchCard } from "./cards/web-search.js";

/**
 * Mounted view of restored history.
 *
 * One component so the whole history is a single `ScrollView` child; the top entry stays the
 * first rendered row. It pages upwards through `OlderPageSource` and compensates `scrollTop`
 * after inserting older turns:
 *
 *     scrollTo(topBefore + addedLines, { disableFollow: true })
 *
 * so the line the user is reading does not move (`performance-and-windowing.md` §3.1). It
 * never calls `scrollToEnd()`; that whitelist action belongs to the session switch itself.
 */

export interface ScrollPort {
  readonly scrollTop: number;
  scrollTo(position: number, options?: { disableFollow?: boolean }): void;
}

export interface HistoryTimelineOptions {
  store: SessionStore;
  pager: OlderPageSource;
  /** Shared card view state (density/style/theme/pins/full-view); app passes its own. */
  cardContext?: CardContext;
  /** Deprecated: pre-#18 palette option retained for callers; cards use `cardContext.theme`. */
  palette?: unknown;
  /** The live primary scroll view, read lazily so the app can create it after the TUI. */
  scroll: () => ScrollPort;
  requestRender: () => void;
  toast?: (message: string) => void;
  /** Width used if `loadOlder` runs before the first render. */
  fallbackWidth?: number;
  /** App-level image overlay, injected so restored images open the same viewer as live ones. */
  openImageViewer?: (source: ImageViewerSource) => void;
  openOriginalImage?: (path: string) => void;
  forceImageFallback?: boolean;
}

interface HistoryImageActions {
  readonly openImageViewer?: (source: ImageViewerSource) => void;
  readonly openOriginalImage?: (path: string) => void;
  readonly forceImageFallback: boolean;
}

/** Guard threshold from the spec: visual rows above the first 24 trigger a prefetch. */
export const UPWARD_PREFETCH_THRESHOLD = 24;

export class HistoryTimeline implements Component {
  private readonly store: SessionStore;
  private readonly pager: OlderPageSource;
  private readonly cardContext: CardContext;
  private readonly scroll: () => ScrollPort;
  private readonly requestRender: () => void;
  private readonly toast: (message: string) => void;
  private readonly fallbackWidth: number;
  private readonly imageActions: HistoryImageActions;

  private turnViews: HistoryTurnView[] = [];
  private loading = false;
  private failed = false;
  private contentRevision = 0;
  private lastWidth: number | undefined;
  private loadPromise: Promise<void> | undefined;
  private cache:
    | {
        width: number;
        revision: number;
        loading: boolean;
        failed: boolean;
        cursor: string | null;
        notices: number;
        lines: readonly string[];
      }
    | undefined;

  constructor(options: HistoryTimelineOptions) {
    this.store = options.store;
    this.pager = options.pager;
    this.cardContext =
      options.cardContext ??
      createCardContext({
        theme: createTheme(BUILTIN_PALETTES.tokyo, "tokyo"),
        requestRender: options.requestRender,
      });
    this.scroll = options.scroll;
    this.requestRender = options.requestRender;
    this.toast = options.toast ?? (() => {});
    this.fallbackWidth = options.fallbackWidth ?? 80;
    this.imageActions = {
      ...(options.openImageViewer === undefined ? {} : { openImageViewer: options.openImageViewer }),
      ...(options.openOriginalImage === undefined ? {} : { openOriginalImage: options.openOriginalImage }),
      forceImageFallback: options.forceImageFallback ?? false,
    };
    this.rebuildViews();
  }

  /** Releases temp files held by command cards (safe to call more than once). */
  dispose(): void {
    for (const view of this.turnViews) view.dispose();
  }

  /** Theme change: drop the composed lines and every turn view's width cache. */
  invalidate(): void {
    this.cache = undefined;
    for (const view of this.turnViews) view.invalidate();
  }

  get isLoadingMore(): boolean {
    return this.loading;
  }

  get loadFailed(): boolean {
    return this.failed;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    this.lastWidth = effectiveWidth;

    if (
      this.cache !== undefined &&
      this.cache.width === effectiveWidth &&
      this.cache.revision === this.contentRevision &&
      this.cache.loading === this.loading &&
      this.cache.failed === this.failed &&
      this.cache.cursor === this.store.nextCursor &&
      this.cache.notices === this.store.notices.length
    ) {
      return this.cache.lines;
    }

    const lines: string[] = [...this.topArea(effectiveWidth)];
    for (const view of this.turnViews) lines.push(...view.render(effectiveWidth));
    lines.push(...this.noticeLines(effectiveWidth));
    this.cache = {
      width: effectiveWidth,
      revision: this.contentRevision,
      loading: this.loading,
      failed: this.failed,
      cursor: this.store.nextCursor,
      notices: this.store.notices.length,
      lines,
    };
    return lines;
  }

  /** Clicking the top entry loads older turns even before the auto-prefetch threshold. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
    if (!this.pager.canLoadOlder || this.loading) return undefined;
    void this.loadOlder();
    return { handled: true };
  }

  /**
   * Called after input that may have scrolled the timeline. Fires once per crossing of the
   * threshold; keeps the loaded state untouched when there is no cursor or a request is live.
   */
  maybePrefetch(scrollTop: number = this.scroll().scrollTop): boolean {
    if (scrollTop >= UPWARD_PREFETCH_THRESHOLD) return false;
    if (this.loading || !this.pager.canLoadOlder) return false;
    void this.loadOlder();
    return true;
  }

  /** Loads one older page and keeps the viewport anchored. Returns after the page settles. */
  async loadOlder(): Promise<void> {
    if (this.loadPromise !== undefined) return this.loadPromise;
    if (this.loading || !this.pager.canLoadOlder) return;

    this.loading = true;
    this.failed = false;
    this.requestRender();

    const width = this.lastWidth ?? this.fallbackWidth;
    const scroll = this.scroll();
    const topBefore = scroll.scrollTop;
    const linesBefore = this.contentLineCount(width);

    const promise = (async () => {
      const outcome = await this.pager.loadOlderPage();
      if (outcome.kind === "page") {
        this.rebuildViews();
        const addedLines = this.contentLineCount(width) - linesBefore;
        // disableFollow makes the compensation authoritative: the view must not snap back
        // to the end just because it happens to sit at maxScrollTop.
        scroll.scrollTo(Math.max(0, topBefore + addedLines), { disableFollow: true });
        this.failed = false;
      } else if (outcome.kind === "legacy-unsupported" || outcome.kind === "error") {
        this.failed = true;
        this.toast(outcome.message);
      }
      this.loading = false;
      this.requestRender();
    })();

    this.loadPromise = promise;
    try {
      await promise;
    } finally {
      this.loadPromise = undefined;
    }
  }

  private rebuildViews(): void {
    this.turnViews = this.store.turns.map((turn) => new HistoryTurnView(turn, this.cardContext, this.imageActions));
    this.contentRevision += 1;
  }

  /** Session-store notices are the single source for restored-session warnings/errors. */
  private noticeLines(width: number): readonly string[] {
    const lines: string[] = [];
    for (const notice of this.store.notices) {
      const text =
        notice.kind === "warning"
          ? `⚠ ${notice.text}`
          : notice.kind === "error"
            ? `✗ ${notice.text}`
            : notice.kind === "compaction"
              ? `── ${notice.text} ──`
              : notice.text;
      const style =
        notice.kind === "warning" ? this.cardContext.theme.amber : notice.kind === "error" ? this.cardContext.theme.red : dim;
      lines.push(...new NoticeCard(text, { style, palette: this.cardContext.theme }).render(width));
    }
    return lines;
  }

  private contentLineCount(width: number): number {
    let count = 0;
    for (const view of this.turnViews) count += view.render(width).length;
    return count;
  }

  private topArea(width: number): readonly string[] {
    const lines = [this.entryLine(width)];
    if (this.loading) lines.push(pad(dim("↑ 正在加载更早的历史…"), width));
    lines.push(pad("", width));
    return lines;
  }

  private entryLine(width: number): string {
    if (this.store.nextCursor === null) return pad(dim("已到会话开头"), width);
    if (this.failed) return pad(this.cardContext.theme.amber("[重试加载]"), width);
    return pad(this.cardContext.theme.accent("[加载更早 5 轮]"), width);
  }
}

/** One restored Turn; its cards are built once from the snapshot and cached by width. */
class HistoryTurnView implements Component {
  private readonly views: readonly Component[];
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(turn: SessionTurn, context: CardContext, imageActions: HistoryImageActions) {
    const views: Component[] = [];
    for (const item of turn.items) views.push(...createHistoryItemViews(turn, item, context, imageActions));

    if (turn.plan !== null && turn.plan.length > 0) {
      const planCard = new PlanCard({ id: `plan-${turn.id}`, context });
      planCard.setPlan({
        steps: turn.plan.map((step) => ({ step: step.step, status: step.status })),
        explanation: null,
      });
      views.push(planCard);
    }

    if (turn.status === "failed") {
      views.push(
        new ErrorCard({
          id: `turn-error-${turn.id}`,
          context,
          message: turn.error?.message ?? "未知错误",
          details: JSON.stringify(turn.error?.codexErrorInfo ?? null, null, 2) ?? "",
        }),
      );
    } else if (turn.status === "interrupted") {
      views.push(new StaticLines([dim("— Turn 已中断 —")]));
    }
    views.push(new StaticLines([""]));
    this.views = views;
  }

  invalidate(): void {
    this.cache = undefined;
    for (const view of this.views) view.invalidate();
  }

  dispose(): void {
    for (const view of this.views) {
      const disposable = view as Component & { dispose?: () => void | Promise<void> };
      if (typeof disposable.dispose === "function") void disposable.dispose();
    }
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache?.width === effectiveWidth) return this.cache.lines;

    const lines: string[] = [];
    for (const view of this.views) lines.push(...view.render(effectiveWidth));

    this.cache = { width: effectiveWidth, lines };
    return lines;
  }
}

/** Pads pre-rendered (or empty) rows to the card width; used for turn separators. */
class StaticLines implements Component {
  constructor(private readonly source: readonly string[]) {}

  invalidate(): void {}

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    return this.source.map((line) => pad(line, effectiveWidth));
  }
}

/** A restored item renders through the same card classes the live timeline uses. */
function createHistoryItemViews(
  turn: SessionTurn,
  item: SessionItem,
  context: CardContext,
  imageActions: HistoryImageActions,
): readonly Component[] {
  switch (item.kind) {
    case "userMessage": {
      const views: Component[] = [new UserMessageCard(item.text, { palette: context.theme })];
      item.images.forEach((path, index) => {
        views.push(createHistoryImageCard(`${item.id}:image:${String(index)}`, context, imageActions, { kind: "file", path }));
      });
      return views;
    }
    case "agentMessage":
      return item.text === ""
        ? []
        : [
            new Markdown(
              item.text,
              2,
              0,
              createMarkdownThemeFrom(context.theme, { highlightCode: createHighlightCode(context.theme) }),
            ),
          ];
    case "reasoning": {
      const card = new ReasoningCard({ id: item.id, context });
      card.setSummary(item.summary);
      card.setRaw(item.content);
      return [card];
    }
    case "commandExecution": {
      const card = new CommandCard({
        id: item.id,
        context,
        command: item.command,
        status: settledCommandStatus(turn, item),
        exitCode: item.exitCode,
        durationMs: item.durationMs,
      });
      if (item.aggregatedOutput !== "") card.update({ aggregatedOutput: item.aggregatedOutput });
      return [card];
    }
    case "mcpToolCall": {
      const result = historyMcpResult(item.result);
      const card = new McpCard({
        id: item.id,
        context,
        server: item.server,
        tool: item.tool,
        arguments: item.arguments,
        status: item.status,
        durationMs: item.durationMs,
        resultText: result.text,
        images: result.images,
        errorMessage: item.error?.message ?? null,
      });
      const views: Component[] = [card];
      result.images.forEach((image, index) => {
        const extension = image.mimeType === "image/jpeg" ? "jpg" : "png";
        views.push(
          createHistoryImageCard(`${item.id}:image:${String(index)}`, context, imageActions, {
            kind: "inline",
            data: image.data,
            mimeType: image.mimeType,
            filename: `${item.server}-${item.tool}-${String(index + 1)}.${extension}`,
          }),
        );
      });
      return views;
    }
    case "webSearch":
      return [new WebSearchCard({ id: item.id, context, query: item.query, results: item.results })];
    case "plan":
      return [new PlanTextCard({ id: item.id, context, text: item.text })];
    case "fileChange":
      return [new FileChangeView(turn, item, context.theme)];
    case "contextCompaction":
      return [new StaticLines([dim("── 上下文已压缩（compacted）──")])];
    case "other":
      return [];
  }
}

function createHistoryImageCard(
  id: string,
  context: CardContext,
  actions: HistoryImageActions,
  source: { kind: "inline"; data: string; mimeType: string; filename?: string } | { kind: "file"; path: string },
): ImageCard {
  return new ImageCard({
    id,
    context,
    source,
    ...(actions.openImageViewer === undefined ? {} : { openViewer: actions.openImageViewer }),
    ...(actions.openOriginalImage === undefined ? {} : { openOriginal: actions.openOriginalImage }),
    ...(actions.forceImageFallback ? { forceFallback: true } : {}),
  });
}

/** Diff rendering itself belongs to ticket #19; the settled stats view stays here. */
class FileChangeView implements Component {
  constructor(
    private readonly turn: SessionTurn,
    private readonly item: Extract<SessionItem, { kind: "fileChange" }>,
    private readonly theme: Theme,
  ) {}

  invalidate(): void {}

  render(width: number): readonly string[] {
    return renderFileChange(this.turn, this.item, this.theme, Math.max(1, Math.floor(width)));
  }
}

function settledCommandStatus(
  turn: SessionTurn,
  item: Extract<SessionItem, { kind: "commandExecution" }>,
): CommandStatus {
  const status = itemDisplayStatus(turn, item);
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    default:
      return "interrupted";
  }
}

function historyMcpResult(value: unknown): {
  readonly text: string;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
} {
  if (typeof value !== "object" || value === null) return { text: "", images: [] };
  const content = Array.isArray((value as { content?: unknown }).content)
    ? ((value as { content: unknown[] }).content as unknown[])
    : [];
  const texts: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") texts.push(record.text);
    else if (record.type === "image" && typeof record.data === "string") {
      images.push({ data: record.data, mimeType: typeof record.mimeType === "string" ? record.mimeType : "image/png" });
    }
  }
  return { text: texts.join("\n"), images };
}

function renderFileChange(
  turn: SessionTurn,
  item: Extract<SessionItem, { kind: "fileChange" }>,
  palette: Theme,
  width: number,
): readonly string[] {
  let added = 0;
  let deleted = 0;
  for (const change of item.changes) {
    const counts = countDiff(change);
    added += counts.added;
    deleted += counts.deleted;
  }

  const status = displayStatusLabel(turn, item, palette);
  const header = `修改 ${item.changes.length} 个文件 · +${added} −${deleted}`;
  const lines: string[] = [pad(`${palette.text(header)}${status === "" ? "" : `  ${status}`}`, width)];
  for (const change of item.changes) {
    const counts = countDiff(change);
    lines.push(pad(dim(`  ${fileMarker(change)} ${fileLabel(change)} +${counts.added} −${counts.deleted}`), width));
  }
  return lines;
}

function displayStatusLabel(turn: SessionTurn, item: SessionItem, palette: Theme): string {
  const status = itemDisplayStatus(turn, item);
  switch (status) {
    case "completed":
      return palette.ok("✓ 完成");
    case "failed":
      return palette.error("✗ 失败");
    case "declined":
      return dim("⊘ 已拒绝");
    case "interrupted":
      return dim("◼ 已中断");
    case "inProgress":
      return dim("… 未完成");
  }
}

function fileMarker(change: FileUpdate): string {
  if (change.kind === "add") return "A";
  if (change.kind === "delete") return "D";
  return change.movePath === null ? "M" : "R";
}

function fileLabel(change: FileUpdate): string {
  return change.movePath === null ? change.path : `${change.path} -> ${change.movePath}`;
}

/** Counts `+`/`-` content lines; add/delete payloads are raw text (no diff markers). */
function countDiff(change: FileUpdate): { added: number; deleted: number } {
  if (change.kind === "add") return { added: countLines(change.diff), deleted: 0 };
  if (change.kind === "delete") return { added: 0, deleted: countLines(change.diff) };

  let added = 0;
  let deleted = 0;
  for (const line of change.diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) deleted += 1;
  }
  return { added, deleted };
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\n$/, "").split("\n").length;
}

function formatDuration(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${ms}ms`;
}

function safeJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  try {
    const text = JSON.stringify(value);
    return text === undefined ? "" : text;
  } catch {
    return "";
  }
}

function pad(line: string, width: number): string {
  return truncateToWidth(line, width, "", true);
}
