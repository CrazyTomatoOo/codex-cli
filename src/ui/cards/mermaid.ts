import { truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { MERMAID_INLINE_MAX_COLUMNS, MermaidEngine, mermaidInlineBudget, mermaidKindLabel } from "../../render/mermaid-engine.js";
import { splitPlainLines } from "./card-text.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";

export interface MermaidCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly source: string;
  /** Shared engine so every diagram in a session reuses the parse/ANSI caches. */
  readonly engine?: MermaidEngine;
  /** Notified when the card's own source or view state changes (the message composer). */
  readonly onChange?: () => void;
}

/** Source rows a folded card may preview before it points at the zoom overlay. */
const SOURCE_PREVIEW_ROWS = 26;

/**
 * Mermaid item card (`timeline-layout.md` §3 Mermaid row, §6 full-view overlay).
 *
 * Budget rules, exactly:
 * - compact: the three-line summary, always;
 * - standard/verbose: the diagram inline only when it fits `min(available, 120)` columns
 *   and ≤ 26 visual rows; anything larger folds to the same three-line summary.
 *
 * The drawing itself is never truncated inline: it either fits or the card folds. The zoom
 * overlay reads the untruncated lines through `fullViewDocument()`.
 */
export class MermaidCard extends BaseCard {
  private readonly engine: MermaidEngine;
  private readonly onChange: (() => void) | undefined;
  private source: string;
  private sourceView = false;
  private document: FullViewDocument | undefined;

  constructor(options: MermaidCardOptions) {
    super({ ...options, autoOpen: (density) => density !== "compact" });
    this.engine = options.engine ?? new MermaidEngine();
    this.onChange = options.onChange;
    this.source = options.source;
  }

  protected override contentChanged(): void {
    super.contentChanged();
    this.onChange?.();
  }

  setSource(source: string): void {
    if (this.source === source) return;
    this.source = source;
    this.contentChanged();
  }

  /** `false` shows the diagram (or its summary); `true` shows the indented source. */
  isSourceView(): boolean {
    return this.sourceView;
  }

  /** The in-card view toggle: a click on the card body (and the zoom overlay's `m`). */
  toggleSourceView(): void {
    this.sourceView = !this.sourceView;
    this.contentChanged();
  }

  // ── header ────────────────────────────────────────────────────────────────

  protected override headerLeft(): string {
    const kind = this.parse().kind;
    const label = mermaidKindLabel(kind, this.source);
    return kind === null ? `◇ Mermaid · ${label}（不支持）` : `◇ Mermaid · ${label}`;
  }

  protected override headerRight(): string {
    const art = this.parse().art;
    if (art === null) return this.context.theme.muted(`${String(this.sourceLineCount())} 行源码`);
    return this.context.theme.muted(`${String(art.width)}×${String(art.plain.length)}`);
  }

  protected override fullViewLabel(): string {
    return "放大";
  }

  // ── body ──────────────────────────────────────────────────────────────────

  protected override bodyLines(innerWidth: number, expanded: boolean): readonly string[] {
    if (this.sourceView) return this.sourcePreview(innerWidth);

    const theme = this.context.theme;
    const parsed = this.parse();
    const art = parsed.art;
    const budget = mermaidInlineBudget(innerWidth);
    const warnings = this.warningLine();

    // Compact is the spec's "always the three-line summary" preset; the pin override
    // does not inline a diagram there.
    if (this.context.density === "compact") {
      const summary = art === null ? this.nullSummary() : this.summaryLines(innerWidth);
      return warnings === null ? summary : [...summary, warnings];
    }

    if (art === null) {
      const notice = parsed.kind === null
        ? `⚠ 渲染器不支持 mermaid 的 ${mermaidKindLabel(parsed.kind, this.source)} 类型，已回退源码预览`
        : `⚠ Mermaid 源码无法解析为${mermaidKindLabel(parsed.kind, this.source)}，已回退源码预览`;
      return [theme.amber(notice), ...this.sourcePreview(innerWidth), ...(warnings === null ? [] : [warnings])];
    }

    const fits = art.width <= budget.columns && art.plain.length <= budget.rows;
    if (!expanded || !fits) {
      const summary = this.summaryLines(innerWidth);
      return warnings === null ? summary : [...summary, warnings];
    }

    const diagram = this.engine.fitLines(this.source, innerWidth, theme, this.context.themeVersion);
    return warnings === null ? diagram : [...diagram, warnings];
  }

  plainText(): string {
    return this.source;
  }

  /** Alias the search/export contract asks for: the raw Mermaid source, ANSI-free. */
  override getSearchableText(): string {
    return this.source;
  }

  override fullViewDocument(): FullViewDocument {
    const self = this;
    this.document ??= {
      get title(): string {
        return `Mermaid · ${mermaidKindLabel(self.parse().kind, self.source)}`;
      },
      variant: "mermaid",
      lines: () => self.zoomLines(),
      plainText: () => self.source,
    };
    return this.document;
  }

  // ── interactions ──────────────────────────────────────────────────────────

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left" && event.y > 0) {
      this.context.selectedId = this.id;
      this.toggleSourceView();
      return { handled: true };
    }
    return super.handleMouse(event);
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private parse(): ReturnType<MermaidEngine["parse"]> {
    return this.engine.parse(this.source);
  }

  private sourceLineCount(): number {
    return splitPlainLines(this.source).length;
  }

  private warningLine(): string | null {
    const warnings = this.parse().warnings;
    if (warnings.length === 0) return null;
    const first = warnings[0] ?? "";
    const count = warnings.length > 1 ? ` 等 ${String(warnings.length)} 条` : "";
    return this.context.theme.amber(`⚠ ${first}${count}`);
  }

  /** The three-line folded card: type, real size, current budget and the two actions. */
  private summaryLines(innerWidth: number): readonly string[] {
    const theme = this.context.theme;
    const art = this.parse().art;
    const budget = mermaidInlineBudget(innerWidth);
    const label = mermaidKindLabel(this.parse().kind, this.source);
    const width = art?.width ?? 0;
    const rows = art?.plain.length ?? 0;
    const reasons: string[] = [];
    if (this.context.density === "compact") reasons.push("紧凑档仅摘要");
    if (width > budget.columns) reasons.push(`超宽 ${String(width)} > ${String(budget.columns)} 列`);
    if (rows > budget.rows) reasons.push(`超高 ${String(rows)} > ${String(budget.rows)} 行`);
    if (reasons.length === 0) reasons.push("已折叠");

    return [
      `◇ ${label} · 整图 ${String(width)} 列 × ${String(rows)} 行`,
      theme.muted(
        `内嵌预算 ${String(budget.columns)} 列（硬顶 ${String(MERMAID_INLINE_MAX_COLUMNS)}）× ${String(budget.rows)} 行 · ${reasons.join(" · ")}`,
      ),
      `放大 查看整图（←→ 平移 · m 切源码） · 点击卡片切源码`,
    ];
  }

  /** Compact card for a source with no art at all (unsupported type or parse failure). */
  private nullSummary(): readonly string[] {
    return [
      `◇ ${mermaidKindLabel(this.parse().kind, this.source)} · 源码 ${String(this.sourceLineCount())} 行`,
      this.context.theme.amber("⚠ 无图形可绘制，已回退源码预览"),
      `放大 查看完整源码 · 点击卡片切源码`,
    ];
  }

  /** Indented, width-clipped source rows; never grows past the shared row budget. */
  private sourcePreview(innerWidth: number): readonly string[] {
    const theme = this.context.theme;
    const lines = splitPlainLines(this.source);
    const shown = lines.slice(0, SOURCE_PREVIEW_ROWS);
    const rows = shown.map((line) => truncateToWidth(`  ${line}`, Math.max(1, innerWidth), "", true));
    if (lines.length > shown.length) {
      rows.push(theme.muted(`  … 其余 ${String(lines.length - shown.length)} 行在放大窗口查看`));
    }
    if (rows.length === 0) rows.push(theme.muted("  （空源码）"));
    return rows;
  }

  private zoomLines(): readonly string[] {
    const parsed = this.parse();
    if (parsed.art === null) return splitPlainLines(this.source);
    const lines = this.engine.diagramLines(this.source, this.context.theme, this.context.themeVersion);
    // The zoom reader is another place the "warnings never withhold the drawing" rule shows:
    // the picture stays whole and the advisory line sits under it.
    const warning = this.warningLine();
    return warning === null ? lines : [...lines, "", warning];
  }
}