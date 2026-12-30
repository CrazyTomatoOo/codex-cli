import {
  Markdown,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { OlderPageSource } from "../backend/history-pager.js";
import { SessionStore, itemDisplayStatus, type SessionItem, type SessionTurn } from "../backend/session-store.js";
import { BUILTIN_PALETTES, createMarkdownThemeFrom, createTheme } from "../render/palette.js";
import { createHighlightCode } from "../render/highlight.js";
import { dim } from "../render/styles.js";
import { BaseCard, createCardContext, type CardContext } from "./cards/base-card.js";
import { AssistantMarkdownCard } from "./cards/assistant-markdown.js";
import { CommandCard, type CommandStatus } from "./cards/command.js";
import { FileChangeCard, type FileChangeStatus } from "./cards/file-change.js";
import { ErrorCard } from "./cards/error.js";
import { ImageCard, type ImageViewerSource } from "./cards/image.js";
import { McpCard } from "./cards/mcp.js";
import { NoticeCard } from "./cards/notice-line.js";
import { PlanCard, PlanTextCard } from "./cards/plan.js";
import { ReasoningCard } from "./cards/reasoning.js";
import { UserMessageCard } from "./cards/user-message.js";
import { WebSearchCard } from "./cards/web-search.js";
import { MOUNT_LIMITS, type MountedTurn } from "./mount-window.js";
import { scrollTopAfterTopInsertion, type CardSpan } from "./scroll-anchor.js";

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
  /** Re-measure the document before a compensation that grew it (see `scroll-anchor.ts`). */
  settleLayout?(): void;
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
  /**
   * A `legacy-unsupported` paging failure (`lifecycle-and-resume.md` §4.3): the app appends a
   * notice carrying the one-click `thread/fork` entry the spec asks for.
   */
  onLegacyPagingFailure?: (message: string) => void;
  /** Width used if `loadOlder` runs before the first render. */
  fallbackWidth?: number;
  /** App-level image overlay, injected so restored images open the same viewer as live ones. */
  openImageViewer?: (source: ImageViewerSource) => void;
  openOriginalImage?: (path: string) => void;
  forceImageFallback?: boolean;
  /**
   * Whether the primary view is sticking to the end. While it is, pi-tui's native
   * `follow: "end"` owns the position, so sliced mounts must not compensate `scrollTop`.
   */
  isFollowingEnd?: () => boolean;
  /**
   * Called after an upward page insert has settled: the app's safe moment for a mount-window
   * collapse check (`performance-and-windowing.md` §2.2).
   */
  onPageInserted?: () => void;
}

export interface HistoryImageActions {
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
  private readonly onLegacyPagingFailure: (message: string) => void;
  private readonly fallbackWidth: number;
  private readonly imageActions: HistoryImageActions;
  private readonly followingEnd: () => boolean;
  private readonly onPageInserted: () => void;

  private turnViews: HistoryTurnView[] = [];
  /** Mounted turn ids, parallel to `turnViews` (oldest first). */
  private turnViewIds: string[] = [];
  /** Older turns waiting for the next cold-mount slice (oldest first). */
  private pendingTurns: SessionTurn[] = [];
  /** Turn ids detached by the mount window, oldest first. */
  private readonly evictedOrder: string[] = [];
  private readonly evictedSet = new Set<string>();
  private mountTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly mountWaiters: (() => void)[] = [];
  private loading = false;
  private failed = false;
  private lastWidth: number | undefined;
  private loadPromise: Promise<void> | undefined;
  /** Composed-row ranges of the last render, so a mouse event can be forwarded by offset. */
  private hitRows: { readonly view: HistoryTurnView; readonly start: number; readonly end: number }[] = [];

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
    this.onLegacyPagingFailure = options.onLegacyPagingFailure ?? (() => {});
    this.fallbackWidth = options.fallbackWidth ?? 80;
    this.followingEnd = options.isFollowingEnd ?? (() => false);
    this.onPageInserted = options.onPageInserted ?? (() => {});
    this.imageActions = {
      ...(options.openImageViewer === undefined ? {} : { openImageViewer: options.openImageViewer }),
      ...(options.openOriginalImage === undefined ? {} : { openOriginalImage: options.openOriginalImage }),
      forceImageFallback: options.forceImageFallback ?? false,
    };
    this.rebuildViews();
  }

  /** Releases temp files held by command cards (safe to call more than once). */
  dispose(): void {
    this.cancelMount();
    for (const view of this.turnViews) view.dispose();
  }

  /**
   * Theme change: invalidate every composed card. The composite itself deliberately keeps no
   * line cache — restored cards have their own caches and their async content changes (an
   * image `readFile`, a section pin) must reach the composed view (H1(c)/D1).
   */
  invalidate(): void {
    for (const view of this.turnViews) view.invalidate();
  }

  /**
   * Rebuilds the Turn views from the `SessionStore` without moving the viewport. Used by the
   * read-only reconnect refresh (A1), where new items were merged into the data layer and the
   * mounted views must pick them up.
   */
  refresh(): void {
    this.rebuildViews({ slice: false });
    this.requestRender();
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
    const lines: string[] = [...this.topArea(effectiveWidth)];
    const hitRows: { view: HistoryTurnView; start: number; end: number }[] = [];
    for (const view of this.turnViews) {
      const rendered = view.render(effectiveWidth);
      if (rendered.length > 0) hitRows.push({ view, start: lines.length, end: lines.length + rendered.length });
      lines.push(...rendered);
    }
    lines.push(...this.noticeLines(effectiveWidth));
    this.hitRows = hitRows;
    return lines;
  }

  /**
   * Clicking the top entry loads older turns even before the auto-prefetch threshold.
   * Everything else is forwarded into the composed Turn view by row offset: restored cards are
   * not layout boxes of their own (they render inside this single component), so without this
   * their headers could never be clicked (`timeline-layout.md:65`, H1(a)).
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left" && event.y === 0) {
      if (!this.pager.canLoadOlder || this.loading) return undefined;
      void this.loadOlder();
      return { handled: true };
    }
    const row = this.hitRows.find((entry) => event.y >= entry.start && event.y < entry.end);
    if (row === undefined) return undefined;
    return row.view.handleMouse({ ...event, y: event.y - row.start });
  }

  /**
   * Cards mounted by this composite, in document order. `app.mountedCards()` spans both mount
   * modes so `Ctrl+O`, `codex.card-next/prev`, `[全文]`, `/expand-all` and the selection sync
   * see restored cards too (H1(b)).
   */
  mountedCards(): readonly BaseCard[] {
    return this.turnViews.flatMap((view) => view.cards());
  }

  /**
   * Visual row of an item's card inside this block (0-based, including the top entry area), or
   * `undefined` when the item has no card here. `/search-full` uses it to scroll a hit into view
   * without reaching into private scroll-view state.
   */
  offsetOfItem(itemId: string, width: number): number | undefined {
    const effectiveWidth = Math.max(1, Math.floor(width));
    let row = this.topArea(effectiveWidth).length;
    for (const view of this.turnViews) {
      const offset = view.offsetOfItem(itemId, effectiveWidth);
      if (offset !== undefined) return row + offset;
      row += view.render(effectiveWidth).length;
    }
    return undefined;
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

  /**
   * Loads one older page and keeps the viewport anchored. Returns after the page settles.
   * `pageLimit` defaults to the pager's 5-turn page; `/search-full` asks for its own 10-turn step.
   */
  async loadOlder(pageLimit?: number): Promise<void> {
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
      const outcome = await this.pager.loadOlderPage(pageLimit === undefined ? undefined : { limit: pageLimit });
      if (outcome.kind === "page") {
        // A page insert is a bounded, user-initiated mount (5-10 turns): rebuild in full
        // document order so the newly loaded page is visible immediately.
        this.rebuildViews({ slice: false });
        const addedLines = this.contentLineCount(width) - linesBefore;
        // disableFollow makes the compensation authoritative: the view must not snap back
        // to the end just because it happens to sit at maxScrollTop.
        scroll.settleLayout?.();
        scroll.scrollTo(Math.max(0, topBefore + addedLines), { disableFollow: true });
        this.failed = false;
        // Safe moment for the app's mount-window collapse check (spec §2.2).
        this.onPageInserted();
      } else if (outcome.kind === "legacy-unsupported") {
        this.failed = true;
        this.toast(outcome.message);
        this.onLegacyPagingFailure(outcome.message);
      } else if (outcome.kind === "error") {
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

  private rebuildViews(options: { slice: boolean } = { slice: true }): void {
    this.cancelMount();
    const turns = this.store.turns.filter((turn) => !this.evictedSet.has(turn.id));
    if (!options.slice) {
      this.pendingTurns = [];
      this.mountTurns(turns);
      return;
    }

    // Cold restore: mount the newest turns (the visible end, where the session lands) in the
    // first macrotask, then complete the older ones in 150-card slices so no single
    // synchronous frame instantiates + highlights more than 300 cards.
    const { initial, pending } = planInitialMount(turns);
    this.pendingTurns = pending;
    this.mountTurns(initial);
    if (this.pendingTurns.length > 0) this.scheduleMountSlice();
  }

  private mountTurns(turns: readonly SessionTurn[]): void {
    this.turnViews = turns.map((turn) => new HistoryTurnView(turn, this.cardContext, this.imageActions));
    this.turnViewIds = turns.map((turn) => turn.id);
  }

  private scheduleMountSlice(): void {
    if (this.mountTimer !== undefined) return;
    this.mountTimer = setTimeout(() => {
      this.mountTimer = undefined;
      this.mountNextSlice();
    }, 0);
  }

  /** Mounts the next (older) slice above the current document top and keeps the reader put. */
  private mountNextSlice(): void {
    const width = this.lastWidth ?? this.fallbackWidth;
    const slice: SessionTurn[] = [];
    let cards = 0;
    while (this.pendingTurns.length > 0) {
      const next = this.pendingTurns.at(-1);
      if (next === undefined) break;
      const cost = estimateCardCount(next);
      if (slice.length > 0 && cards + cost > MOUNT_LIMITS.sliceCards) break;
      this.pendingTurns.pop();
      slice.push(next);
      cards += cost;
    }
    // `slice` is newest-first (popped from the end); keep document order oldest → newest.
    slice.reverse();
    if (slice.length === 0) {
      this.finishMount();
      return;
    }

    const topBefore = this.scroll().scrollTop;
    const following = this.followingEnd();
    const views = slice.map((turn) => new HistoryTurnView(turn, this.cardContext, this.imageActions));
    const addedLines = views.reduce((total, view) => total + view.render(width).length, 0);
    this.turnViews = [...views, ...this.turnViews];
    this.turnViewIds = [...slice.map((turn) => turn.id), ...this.turnViewIds];
    if (!following) {
      const scroll = this.scroll();
      scroll.settleLayout?.();
      scroll.scrollTo(scrollTopAfterTopInsertion(topBefore, addedLines), { disableFollow: true });
    }
    this.requestRender();

    if (this.pendingTurns.length > 0) this.scheduleMountSlice();
    else this.finishMount();
  }

  private finishMount(): void {
    for (const waiter of this.mountWaiters.splice(0)) waiter();
  }

  private cancelMount(): void {
    if (this.mountTimer !== undefined) {
      clearTimeout(this.mountTimer);
      this.mountTimer = undefined;
    }
    this.pendingTurns = [];
    this.finishMount();
  }

  // ── mount window ──────────────────────────────────────────────────────────

  /** True while older turns are still arriving in slices. */
  get isMounting(): boolean {
    return this.mountTimer !== undefined || this.pendingTurns.length > 0;
  }

  /** Turns currently attached to the document (the mounted window). */
  get mountedTurnCount(): number {
    return this.turnViews.length;
  }

  /** Resolves once every pending cold-mount slice has been attached. */
  settleMounts(): Promise<void> {
    if (!this.isMounting) return Promise.resolve();
    return new Promise((resolve) => {
      this.mountWaiters.push(resolve);
    });
  }

  /** Document rows the load-earlier entry occupies above the first Turn. */
  topAreaHeight(width: number): number {
    return this.topArea(Math.max(1, Math.floor(width))).length;
  }

  /**
   * One snapshot per mounted Turn, for `planEviction`. `top` is measured in document rows,
   * including the entry area, exactly like the live timeline's block offsets.
   */
  mountSnapshots(width: number): readonly MountedTurn[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    let row = this.topAreaHeight(effectiveWidth);
    const snapshots: MountedTurn[] = [];
    for (let index = 0; index < this.turnViews.length; index++) {
      const view = this.turnViews[index];
      if (view === undefined) continue;
      const height = view.render(effectiveWidth).length;
      snapshots.push({
        turnId: this.turnViewIds[index] ?? "",
        top: row,
        height,
        cards: view.cardCount,
        complete: true,
        itemIds: view.itemIds(),
      });
      row += height;
    }
    return snapshots;
  }

  /** Card spans of the mounted Turns, in document order (entry area included). */
  cardSpans(width: number): readonly CardSpan[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    let row = this.topAreaHeight(effectiveWidth);
    const spans: CardSpan[] = [];
    for (const view of this.turnViews) {
      for (const span of view.itemSpans(effectiveWidth)) {
        spans.push({ id: span.id, top: row + span.top, height: span.height });
      }
      row += view.render(effectiveWidth).length;
    }
    return spans;
  }

  get evictedCount(): number {
    return this.evictedOrder.length;
  }

  evictedTurnIds(): readonly string[] {
    return [...this.evictedOrder];
  }

  /**
   * Detaches the given Turns from the document and returns the exact number of removed rows.
   * Data-layer objects stay in the `SessionStore`, so re-expansion is a local rebuild.
   */
  evictTurns(turnIds: readonly string[]): number {
    if (turnIds.length === 0) return 0;
    const width = this.lastWidth ?? this.fallbackWidth;
    const targets = new Set(turnIds);
    const remainingViews: HistoryTurnView[] = [];
    const remainingIds: string[] = [];
    let removed = 0;

    for (let index = 0; index < this.turnViews.length; index++) {
      const view = this.turnViews[index];
      const id = this.turnViewIds[index];
      if (view === undefined || id === undefined) continue;
      if (targets.has(id)) {
        removed += view.render(width).length;
        this.evictedSet.add(id);
        if (!this.evictedOrder.includes(id)) this.evictedOrder.push(id);
        continue;
      }
      remainingViews.push(view);
      remainingIds.push(id);
    }

    this.turnViews = remainingViews;
    this.turnViewIds = remainingIds;
    this.requestRender();
    return removed;
  }

  /**
   * Re-expands the `count` Turns adjacent to the evicted region (the most recently evicted,
   * which sit directly above the mounted window). Data-layer rebuild, no network.
   */
  expandAdjacent(count: number): { readonly turnIds: readonly string[]; readonly addedLines: number } {
    if (count <= 0 || this.evictedOrder.length === 0) return { turnIds: [], addedLines: 0 };
    const width = this.lastWidth ?? this.fallbackWidth;
    const take = this.evictedOrder.slice(Math.max(0, this.evictedOrder.length - Math.floor(count)));
    const rebuilt: HistoryTurnView[] = [];
    const rebuiltIds: string[] = [];
    let addedLines = 0;

    for (const turnId of take) {
      const turn = this.store.getTurn(turnId);
      this.evictedSet.delete(turnId);
      const position = this.evictedOrder.indexOf(turnId);
      if (position >= 0) this.evictedOrder.splice(position, 1);
      if (turn === undefined) continue;
      const view = new HistoryTurnView(turn, this.cardContext, this.imageActions);
      rebuilt.push(view);
      rebuiltIds.push(turnId);
      addedLines += view.render(width).length;
    }

    this.turnViews = [...rebuilt, ...this.turnViews];
    this.turnViewIds = [...rebuiltIds, ...this.turnViewIds];
    this.requestRender();
    return { turnIds: take, addedLines };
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

/**
 * One restored Turn; its cards are built once from the snapshot and each keeps its own
 * `render(width)` cache. The view itself only concatenates those cached rows (no line cache),
 * so a card's pin/selection/async-content change is visible on the next frame.
 */
class HistoryTurnView implements Component {
  private readonly views: readonly Component[];
  /** `startView` is the index of the first component rendered for `itemId`. */
  private readonly itemStarts: readonly { readonly itemId: string; readonly startView: number }[];
  /** Composed-row ranges of the last render, for forwarding mouse events by offset. */
  private hitRows: { readonly view: Component; readonly start: number; readonly end: number }[] = [];

  constructor(turn: SessionTurn, context: CardContext, imageActions: HistoryImageActions) {
    const views: Component[] = [];
    const itemStarts: { itemId: string; startView: number }[] = [];
    for (const item of turn.items) {
      itemStarts.push({ itemId: item.id, startView: views.length });
      views.push(...createHistoryItemViews(turn, item, context, imageActions));
    }
    this.itemStarts = itemStarts;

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

  /**
   * One span per item card, in document order. Used by the app's anchor transaction
   * (density / `card_style` switch, card pin toggles) on restored history.
   */
  itemSpans(width: number): readonly CardSpan[] {
    const rows = new Map<number, number>();
    let row = 0;
    for (let index = 0; index < this.views.length; index++) {
      rows.set(index, row);
      row += (this.views[index]?.render(width) ?? []).length;
    }
    const spans: CardSpan[] = [];
    for (const entry of this.itemStarts) {
      const view = this.views[entry.startView];
      spans.push({
        id: entry.itemId,
        top: rows.get(entry.startView) ?? 0,
        height: view === undefined ? 0 : view.render(width).length,
      });
    }
    return spans;
  }

  /** Card components this Turn owns (turn separators and static notices excluded). */
  get cardCount(): number {
    return this.views.filter((view) => !(view instanceof StaticLines)).length;
  }

  /** Selectable structured cards of this Turn, in document order (`BaseCard` seam). */
  cards(): readonly BaseCard[] {
    return this.views.filter((view): view is BaseCard => view instanceof BaseCard);
  }

  /** Stable item ids owned by this Turn, in document order (pin/selection accounting). */
  itemIds(): readonly string[] {
    return this.itemStarts.map((entry) => entry.itemId);
  }

  /** Row where the card for `itemId` starts, relative to this turn block. */
  offsetOfItem(itemId: string, width: number): number | undefined {
    const start = this.itemStarts.find((entry) => entry.itemId === itemId);
    if (start === undefined) return undefined;
    let row = 0;
    for (let index = 0; index < start.startView; index++) {
      row += (this.views[index]?.render(width) ?? []).length;
    }
    return row;
  }

  invalidate(): void {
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
    const lines: string[] = [];
    const hitRows: { view: Component; start: number; end: number }[] = [];
    for (const view of this.views) {
      const rendered = view.render(effectiveWidth);
      if (rendered.length > 0) hitRows.push({ view, start: lines.length, end: lines.length + rendered.length });
      lines.push(...rendered);
    }
    this.hitRows = hitRows;
    return lines;
  }

  /** Forwards a click into the card that owns the row, like `MermaidMarkdownBody`. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = this.hitRows.find((entry) => event.y >= entry.start && event.y < entry.end);
    if (row === undefined) return undefined;
    const target = row.view as Component & {
      handleMouse?: (mouse: TuiMouseEvent) => TuiMouseEventResult | undefined;
    };
    if (typeof target.handleMouse !== "function") return undefined;
    return target.handleMouse({ ...event, y: event.y - row.start });
  }
}

/** Pads pre-rendered (or empty) rows to the card width; used for turn separators. */
class StaticLines implements Component {
  constructor(private readonly source: readonly string[]) {}

  private cache: { readonly width: number; readonly lines: readonly string[] } | undefined;

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache?.width === effectiveWidth) return this.cache.lines;
    const lines = this.source.map((line) => pad(line, effectiveWidth));
    this.cache = { width: effectiveWidth, lines };
    return lines;
  }
}

/**
 * The cards of one restored item, built with the same card classes the live timeline uses.
 * Exported so live Turn blocks can be rebuilt from the data layer after mount-window
 * eviction (`performance-and-windowing.md` §2.3) without a second card factory.
 */
export function createHistoryItemViews(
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
      if (item.text === "") return [];
      {
        // A restored reply renders through the same markdown body the live one uses, so
        // Mermaid fences come back as cards instead of raw code blocks.
        const makeMarkdown = (): Markdown =>
          new Markdown(
            "",
            2,
            0,
            createMarkdownThemeFrom(context.theme, { highlightCode: createHighlightCode(context.theme) }),
          );
        const card = new AssistantMarkdownCard({
          markdown: makeMarkdown(),
          requestRender: () => {},
          mermaid: { context, createMarkdown: makeMarkdown, idPrefix: item.id },
        });
        card.setText(item.text);
        return [card];
      }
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
      return [
        new FileChangeCard({
          id: item.id,
          context,
          changes: item.changes,
          status: settledFileChangeStatus(turn, item),
        }),
      ];
    case "contextCompaction":
      return [new StaticLines([dim("── 上下文已压缩（compacted）──")])];
    case "other":
      return [];
  }
}

/**
 * Item-level rebuild of one settled Turn. The live timeline uses it when the mount window
 * re-expands Turns from the data layer, so a re-expanded Turn looks exactly like restored
 * history instead of re-running the streaming path.
 */
export function createSettledTurnComponents(
  turn: SessionTurn,
  context: CardContext,
  imageActions: HistoryImageActions,
): readonly Component[] {
  const views: Component[] = [];
  for (const item of turn.items) views.push(...createHistoryItemViews(turn, item, context, imageActions));
  return views;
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

function settledFileChangeStatus(
  turn: SessionTurn,
  item: Extract<SessionItem, { kind: "fileChange" }>,
): FileChangeStatus {
  const status = itemDisplayStatus(turn, item);
  return status === "completed" || status === "failed" || status === "declined" ? status : "inProgress";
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

/**
 * Cheap pre-build estimate of a Turn's card components. Card counts only decide where a
 * cold-mount slice boundary falls; a Turn is never built to measure it.
 */
function estimateCardCount(turn: SessionTurn): number {
  const extras = (turn.plan !== null && turn.plan.length > 0 ? 1 : 0) + (turn.status === "failed" ? 1 : 0);
  return Math.max(1, turn.items.length + extras);
}

/**
 * Splits a cold restore into the synchronous first batch (the newest Turns — the visible end)
 * and the older Turns that follow in `setTimeout(…, 0)` slices. At least the newest Turn is
 * always mounted synchronously, so a single huge Turn never leaves an empty document.
 */
export function planInitialMount(turns: readonly SessionTurn[]): {
  readonly initial: SessionTurn[];
  readonly pending: SessionTurn[];
} {
  if (turns.length === 0) return { initial: [], pending: [] };
  let budget = MOUNT_LIMITS.syncMountCards;
  let startIndex = turns.length;
  while (startIndex > 0) {
    const turn = turns[startIndex - 1];
    if (turn === undefined) break;
    const cost = estimateCardCount(turn);
    if (startIndex < turns.length && budget - cost < 0) break;
    budget -= cost;
    startIndex -= 1;
  }
  return { initial: turns.slice(startIndex), pending: turns.slice(0, startIndex) };
}
