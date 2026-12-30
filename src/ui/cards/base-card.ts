import { truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { CardStyle } from "../../config/toml-config.js";
import type { Theme } from "../../render/palette.js";
import { BUILTIN_PALETTES, createTheme } from "../../render/palette.js";
import type { DensityPreset } from "../density.js";
import { isExpanded, PinStore, type PinState } from "../pins.js";

/**
 * The card seam every structured timeline item builds on.
 *
 * Contract (`timeline-layout.md` §7, `performance-and-windowing.md` §1.1):
 * - `render(width)` is cached on width · content version · theme version · density ·
 *   card style · pin state · selection, and returns the **same array reference** on a hit;
 * - every line satisfies `visibleWidth(line) <= width` (and is in fact padded to it);
 * - a stable `id` (the protocol item id) keys the outer pin map;
 * - `plainText()` is the ANSI-free searchable/export source, `readPlainText()` the async
 *   variant for spilled buffers, and `fullViewDocument()` the full-view reader source.
 */

export type CardKind = "normal" | "running" | "error" | "purple";

export type CardChrome = "framed" | "rail" | "quote";

/** Source for the full-view overlay; bound to the underlying data, not the card instance. */
export interface FullViewDocument {
  readonly title: string;
  /** Current sync snapshot (tail for a spilled running buffer). */
  lines(): readonly string[];
  /** Full plain text for copy/export; async when the content has spilled to disk. */
  plainText(): string;
  readLines?(): Promise<readonly string[]>;
  readPlainText?(): Promise<string>;
  /** Running commands notify the reader so it can follow appends while at the bottom. */
  subscribe?(listener: () => void): () => void;
  readonly wrapDefault?: boolean;
  /**
   * Which reader handles this document. `mermaid` opens the pan/zoom overlay that reads
   * untruncated diagram lines; omitted means the generic full-view reader.
   */
  readonly variant?: "mermaid";
}

export interface CardContext {
  density: DensityPreset;
  cardStyle: CardStyle;
  readonly theme: Theme;
  themeVersion: number;
  readonly pins: PinStore;
  selectedId: string | null;
  requestRender(): void;
  openFullView(document: FullViewDocument): void;
  /**
   * Copied when the header's `[复制]` action is clicked (`timeline-layout.md` §6): the app
   * writes `readPlainText()` to the clipboard and toasts. Absent in standalone contexts.
   */
  copyCard?(card: BaseCard): void;
  /**
   * A click selected this card. The app owns selection (it also syncs `CardSelection`, focus
   * and invalidation, `keybindings-and-commands.md` §2.2); absent in standalone contexts,
   * where the card writes `selectedId` itself.
   */
  selectCard?(id: string): void;
  /** Live terminal height; image budgets use half of it. Default 24 for standalone cards. */
  viewportRows(): number;
  /**
   * The app's "capture anchor → mutate → restore anchor" transaction
   * (`performance-and-windowing.md` §3.1). A card announces a height-changing local action
   * here so the reader's rows do not move when the card sits above the viewport. Absent in
   * standalone contexts (tests, bootstrap), where the action simply runs.
   */
  anchoredChange?<T>(mutate: () => T): T;
}

export interface CardContextOptions {
  readonly density?: DensityPreset;
  readonly cardStyle?: CardStyle;
  readonly theme?: Theme;
  readonly themeVersion?: number;
  readonly pins?: PinStore;
  readonly selectedId?: string | null;
  readonly requestRender?: () => void;
  readonly openFullView?: (document: FullViewDocument) => void;
  readonly copyCard?: (card: BaseCard) => void;
  readonly selectCard?: (id: string) => void;
  readonly viewportRows?: () => number;
  readonly anchoredChange?: <T>(mutate: () => T) => T;
}

/** Standalone context for tests and for cards rendered before the app wires itself in. */
export function createCardContext(options: CardContextOptions = {}): CardContext {
  return {
    density: options.density ?? "standard",
    cardStyle: options.cardStyle ?? "framed",
    theme: options.theme ?? createTheme(BUILTIN_PALETTES.tokyo, "tokyo"),
    themeVersion: options.themeVersion ?? 0,
    pins: options.pins ?? new PinStore(),
    selectedId: options.selectedId ?? null,
    requestRender: options.requestRender ?? (() => {}),
    openFullView: options.openFullView ?? (() => {}),
    ...(options.copyCard === undefined ? {} : { copyCard: options.copyCard }),
    ...(options.selectCard === undefined ? {} : { selectCard: options.selectCard }),
    viewportRows: options.viewportRows ?? (() => 24),
    ...(options.anchoredChange === undefined ? {} : { anchoredChange: options.anchoredChange }),
  };
}

export interface BaseCardOptions {
  readonly id: string;
  readonly context: CardContext;
  readonly kind?: CardKind;
  readonly chrome?: CardChrome;
  readonly autoOpen?: (density: DensityPreset) => boolean;
}

/** One clickable header action and its column range inside the card width. */
interface HeaderHit {
  readonly action: "full-view" | "copy";
  readonly start: number;
  readonly end: number;
}

interface RightActions {
  readonly text: string;
  /** Action ranges relative to the start of the action cluster (after the status badge). */
  readonly actions: readonly { readonly action: "full-view" | "copy"; readonly offset: number; readonly width: number }[];
}

export abstract class BaseCard implements Component {
  readonly id: string;
  protected readonly context: CardContext;
  protected kind: CardKind;

  private readonly fixedChrome: CardChrome | undefined;
  private readonly autoOpenDefault: ((density: DensityPreset) => boolean) | undefined;
  private contentVersion = 0;
  private cache: { readonly key: string; readonly lines: readonly string[] } | undefined;
  /** Column ranges of the clickable header actions, from the last build. */
  private headerHits: readonly HeaderHit[] = [];

  constructor(options: BaseCardOptions) {
    this.id = options.id;
    this.context = options.context;
    this.kind = options.kind ?? "normal";
    this.fixedChrome = options.chrome;
    this.autoOpenDefault = options.autoOpen;
  }

  // ── subclass surface ──────────────────────────────────────────────────────

  protected abstract headerLeft(): string;

  protected headerRight(): string {
    return "";
  }

  /** Body rows in the card's inner width. The base truncates and pads each row. */
  protected abstract bodyLines(innerWidth: number, expanded: boolean): readonly string[];

  protected footerText(): string {
    return "";
  }

  /** Whether the density default opens this card (`auto` pin state). */
  protected autoOpen(density: DensityPreset): boolean {
    return this.autoOpenDefault?.(density) ?? false;
  }

  /** ANSI-free raw content for search/export. */
  abstract plainText(): string;

  /**
   * The shared searchable-text contract (`search-and-export.md`): ANSI-free metadata that a
   * later full-card search/export slice can index without touching card internals.
   */
  getSearchableText(): string {
    return this.plainText();
  }

  /** Async variant used when a running buffer has spilled to disk. */
  readPlainText(): Promise<string> {
    return Promise.resolve(this.plainText());
  }

  /** The document the full-view reader binds to; `undefined` hides the `全文` action. */
  fullViewDocument(): FullViewDocument | undefined {
    return undefined;
  }

  /**
   * Local file the card is about, for card-selection mode's `o` (ticket #27). Cards without
   * an external subject return `undefined` and the app toasts instead of opening anything.
   */
  externalPath(): string | undefined {
    return undefined;
  }

  /** Label of the full-view action in the header (`放大` for readers that zoom instead). */
  protected fullViewLabel(): string {
    return "全文";
  }

  // ── pin / selection ───────────────────────────────────────────────────────

  isExpanded(): boolean {
    return isExpanded(this.context.pins.get(this.id), this.autoOpen(this.context.density));
  }

  pinState(): PinState {
    return this.context.pins.get(this.id);
  }

  togglePin(): void {
    // A pin change re-composes one card: if it sits above the viewport the app compensates
    // `scrollTop` by the height delta so the reader's rows stay put.
    this.runAnchored(() => {
      this.context.pins.toggle(this.id, this.isExpanded());
      this.contentChanged();
    });
  }

  setPin(state: PinState): void {
    this.runAnchored(() => {
      this.context.pins.set(this.id, state);
      this.contentChanged();
    });
  }

  protected runAnchored<T>(mutate: () => T): T {
    const anchored = this.context.anchoredChange;
    return anchored === undefined ? mutate() : anchored(mutate);
  }

  setKind(kind: CardKind): void {
    if (this.kind === kind) return;
    this.kind = kind;
    this.contentChanged();
  }

  protected contentChanged(): void {
    this.contentVersion += 1;
    this.cache = undefined;
    this.requestRender();
  }

  protected requestRender(): void {
    this.context.requestRender();
  }

  // ── component contract ────────────────────────────────────────────────────

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const pin = this.context.pins.get(this.id);
    const selected = this.context.selectedId === this.id;
    const key = [
      effectiveWidth,
      this.contentVersion,
      this.context.themeVersion,
      this.context.density,
      this.context.cardStyle,
      this.fixedChrome ?? "",
      this.kind,
      pin,
      selected ? 1 : 0,
      this.fullViewDocument() === undefined ? 0 : 1,
    ].join("|");

    if (this.cache?.key === key) return this.cache.lines;

    const lines = this.build(effectiveWidth, pin, selected);
    this.cache = { key, lines };
    return lines;
  }

  private build(width: number, pin: PinState, selected: boolean): readonly string[] {
    const expanded = isExpanded(pin, this.autoOpen(this.context.density));
    const chrome = this.fixedChrome ?? this.context.cardStyle;

    if (width < 4) {
      const title = `${selected ? "▸ " : ""}${this.headerLeft()}`;
      return [truncateToWidth(title, width, "", true)];
    }

    const theme = this.context.theme;
    const paint = this.borderPainter(theme, selected);
    const title = `${selected ? `${theme.accent("▸ ")}` : ""}${this.headerLeft()}`;
    const right = this.rightActions(theme, expanded);
    const body = this.bodyLines(Math.max(1, width - 4), expanded);
    const footer = this.footerText();
    // `rowWithRight` (rail/quote) right-aligns, so the cluster ends on the last column; the
    // framed header reserves `" ─╮"` after it.
    const rightStart = chrome === "framed" || this.fixedChrome === "framed" ? width - 3 - visibleWidth(right.text) : width - visibleWidth(right.text);
    this.headerHits = this.headerHitRanges(right, rightStart, width);

    switch (chrome) {
      case "quote":
        return this.buildQuote(width, title, right.text, body, theme, paint);
      case "rail":
        return this.buildRail(width, title, right.text, body, footer, theme, paint);
      case "framed":
      default:
        return this.buildFramed(width, title, right.text, body, footer, theme, paint);
    }
  }

  /**
   * The header's right cluster: `[status]  [复制]  [全文]  [展开|收起]`
   * (`timeline-layout.md` §6). `复制` is always offered — every card can copy its raw plain
   * text — while `全文` only exists when the card has a reader document.
   */
  private rightActions(theme: Theme, expanded: boolean): RightActions {
    const status = this.headerRight();
    const labels: { readonly label: string; readonly action?: "full-view" | "copy" }[] = [];
    labels.push({ label: "复制", action: "copy" });
    if (this.fullViewDocument() !== undefined) labels.push({ label: this.fullViewLabel(), action: "full-view" });
    labels.push({ label: expanded ? "收起" : "展开" });

    const separator = "  ";
    const actions: { action: "full-view" | "copy"; offset: number; width: number }[] = [];
    let offset = 0;
    for (const entry of labels) {
      if (entry.action !== undefined) actions.push({ action: entry.action, offset, width: visibleWidth(entry.label) });
      offset += visibleWidth(entry.label) + visibleWidth(separator);
    }
    const text = labels.map((entry) => entry.label).join(separator);
    const prefix = status === "" ? 0 : visibleWidth(status) + visibleWidth(separator);
    const shifted = actions.map((action) => ({ ...action, offset: action.offset + prefix }));
    const hint = theme.muted(text);
    return { text: status === "" ? hint : `${status}${separator}${hint}`, actions: shifted };
  }

  /** Absolute column ranges for the actions; a degraded (truncated) cluster offers none. */
  private headerHitRanges(right: RightActions, rightStart: number, width: number): readonly HeaderHit[] {
    const rightWidth = visibleWidth(right.text);
    // `rowWithRight` truncates the cluster when it cannot share the row: no stable columns.
    const fits = rightWidth + 1 < width && rightStart >= 0;
    if (!fits) return [];
    return right.actions.map((action) => ({
      action: action.action,
      start: rightStart + action.offset,
      end: rightStart + action.offset + action.width - 1,
    }));
  }

  private borderPainter(theme: Theme, selected: boolean): (text: string) => string {
    if (selected) return theme.accent;
    if ((this.fixedChrome ?? this.context.cardStyle) === "quote") return theme.accentSoft;
    switch (this.kind) {
      case "error":
        return theme.red;
      case "running":
        return theme.amber;
      case "purple":
        return theme.purple;
      default:
        return theme.border;
    }
  }

  private buildFramed(
    width: number,
    title: string,
    right: string,
    body: readonly string[],
    footer: string,
    theme: Theme,
    paint: (text: string) => string,
  ): readonly string[] {
    const inner = width - 4;
    const lines: string[] = [this.framedTop(width, title, right, paint)];

    for (const row of body) {
      lines.push(`${paint("│")} ${truncateToWidth(row, inner, "", true)} ${paint("│")}`);
    }

    lines.push(this.framedBottom(width, footer, theme, paint));
    return lines.map((line) => padExact(line, width));
  }

  private framedTop(width: number, title: string, right: string, paint: (text: string) => string): string {
    const prefixWidth = 3; // "╭─ "
    const rightWidth = right === "" ? 0 : visibleWidth(right);
    const suffixWidth = right === "" ? 3 : rightWidth + 4; // " ─╮" | " <right> ─╮"
    const available = width - prefixWidth - 1 - suffixWidth;

    if (available < 1) return `${paint("╭─ ")}${truncateToWidth(`${title} ${right}`, Math.max(0, width - prefixWidth), "…")}`;

    const titleMax = Math.max(1, available - 1);
    const titleCut = visibleWidth(title) > titleMax ? truncateToWidth(title, titleMax, "…") : title;
    const dashes = Math.max(1, width - prefixWidth - visibleWidth(titleCut) - 1 - suffixWidth);
    const suffix = right === "" ? `${paint(" ")}${paint("─╮")}` : ` ${right} ${paint("─╮")}`;
    return `${paint("╭─ ")}${titleCut}${paint(" ")}${paint("─".repeat(dashes))}${suffix}`;
  }

  private framedBottom(width: number, footer: string, theme: Theme, paint: (text: string) => string): string {
    if (footer === "") return `${paint("╰")}${paint("─".repeat(Math.max(0, width - 2)))}${paint("╯")}`;

    const styledFooter = theme.muted(footer);
    const available = width - 5 - visibleWidth(styledFooter);
    if (available < 0) {
      return `${paint("╰─ ")}${truncateToWidth(styledFooter, Math.max(0, width - 4), "…")}${paint("╯")}`;
    }
    return `${paint("╰─ ")}${styledFooter}${paint(" ")}${paint("─".repeat(available))}${paint("╯")}`;
  }

  private buildRail(
    width: number,
    title: string,
    right: string,
    body: readonly string[],
    footer: string,
    theme: Theme,
    paint: (text: string) => string,
  ): readonly string[] {
    const inner = width - 4;
    const bar = `${paint("┃")}`;
    const lines: string[] = [rowWithRight(` ${bar}  ${title}`, right, width)];

    for (const row of body) {
      lines.push(`${" "}${bar}  ${truncateToWidth(row, inner, "", true)}`);
    }
    if (footer !== "") lines.push(`${padExact(` ${theme.muted("┃")}  ${theme.muted(footer)}`, width)}`);
    return lines.map((line) => padExact(line, width));
  }

  private buildQuote(
    width: number,
    title: string,
    right: string,
    body: readonly string[],
    theme: Theme,
    paint: (text: string) => string,
  ): readonly string[] {
    const bar = paint("│");
    const inner = Math.max(1, width - 2);
    const lines: string[] = [rowWithRight(`${bar} ${title}`, right, width)];
    for (const row of body) lines.push(`${bar} ${truncateToWidth(row, inner, "", true)}`);
    void theme;
    return lines.map((line) => padExact(line, width));
  }

  // ── mouse ─────────────────────────────────────────────────────────────────

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (this.context.selectCard === undefined) this.context.selectedId = this.id;
    else this.context.selectCard(this.id);

    if (event.y === 0) {
      // Header buttons win over the generic "click the header toggles" rule
      // (`keybindings-and-commands.md` §2.2).
      const hit = this.headerHits.find((candidate) => event.x >= candidate.start && event.x <= candidate.end);
      if (hit?.action === "full-view") {
        const document = this.fullViewDocument();
        if (document !== undefined) this.context.openFullView(document);
      } else if (hit?.action === "copy") {
        this.context.copyCard?.(this);
      } else {
        this.togglePin();
      }
      this.requestRender();
      return { handled: true };
    }

    this.requestRender();
    return { handled: true };
  }
}

function padExact(line: string, width: number): string {
  return truncateToWidth(line, width, "", true);
}

/** Left text plus right-aligned text, truncating the left side first. Always padded. */
export function rowWithRight(left: string, right: string, width: number): string {
  if (right === "") return padExact(left, width);

  const rightWidth = visibleWidth(right);
  if (rightWidth + 1 >= width) return padExact(truncateToWidth(right, width, "", true), width);

  const leftCut = truncateToWidth(left, width - rightWidth - 1, "…", false);
  const padding = Math.max(1, width - visibleWidth(leftCut) - rightWidth);
  return padExact(`${leftCut}${" ".repeat(padding)}${right}`, width);
}