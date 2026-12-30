import { truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { BUILTIN_PALETTES, createTheme, type Theme } from "../render/palette.js";
import { dim } from "../render/styles.js";
import { DENSITY_LABELS, densityIndicatorLabel, type DensityPreset } from "./density.js";
import {
  contextBarFill,
  formatContextUsage,
  formatContextUsageCompact,
  formatPlanSummary,
  formatRateWindow,
  rateSeverity,
  type ContextIndicator,
  type ContextUsage,
  type PlanSummary,
  type RateWindowSummary,
} from "./footer-segments.js";

/**
 * The fixed footer under the Editor.
 *
 * Layout contract (`timeline-layout.md` §5): two rows, and **every row satisfies
 * `visibleWidth <= width` and never wraps** — a wrapping footer would change the layout
 * height mid-stream and make the timeline jump.
 *
 * Row 1: `model · effort │ approval/sandbox │ shortened cwd (branch)` + a plain-text,
 * clickable density indicator at the right (width >= 90).
 * Row 2: context usage (`已用`) │ rate limits (`剩`) │ `Plan x/y · 当前步骤…`, with the
 * rate bucket dropped below 90 columns and the whole row squeezed to one core line below 60.
 * Legacy thread/activity fields remain for callers that do not feed the new buckets.
 */

export type FooterActivity = "idle" | "running";

export interface FooterState {
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly approvalPolicy: string | null;
  readonly sandbox: string | null;
  readonly cwd: string;
  readonly homeDir: string;
  readonly branch: string | null;
  readonly threadId: string | null;
  readonly activity: FooterActivity;
  readonly spinner: string;
  readonly transient: string | null;
  readonly density: DensityPreset;
  readonly contextUsage: ContextUsage | null;
  readonly rateLimits: readonly RateWindowSummary[] | null;
  readonly plan: PlanSummary | null;
  readonly contextIndicator: ContextIndicator;
  /** Card selection mode is on: show the `选卡中` badge (ticket #27). */
  readonly cardMode?: boolean;
}

export interface FooterOptions {
  readonly theme?: Theme;
  /** Called when the right-aligned density indicator is clicked. */
  readonly onDensityClick?: () => void;
}

const SEPARATOR = "  │  ";
const NARROW_SEPARATOR = "  ·  ";

export class Footer implements Component {
  private current: FooterState;
  private readonly theme: Theme;
  private readonly onDensityClick: (() => void) | undefined;
  private cache: { width: number; lines: readonly string[] } | undefined;
  private densityIndicatorShown = false;

  constructor(initial: Partial<FooterState> & { cwd: string }, options: FooterOptions = {}) {
    this.current = {
      model: null,
      reasoningEffort: null,
      approvalPolicy: null,
      sandbox: null,
      homeDir: "",
      branch: null,
      threadId: null,
      activity: "idle",
      spinner: "",
      transient: null,
      density: "standard",
      contextUsage: null,
      rateLimits: null,
      plan: null,
      contextIndicator: "bar",
      ...initial,
    };
    this.theme = options.theme ?? createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
    this.onDensityClick = options.onDensityClick;
  }

  get state(): FooterState {
    return this.current;
  }

  /** Merges new state. The caller owns `requestRender()`; caching is invalidated here. */
  update(patch: Partial<FooterState>): void {
    this.current = { ...this.current, ...patch };
    this.cache = undefined;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    if (this.cache && this.cache.width === effectiveWidth) return this.cache.lines;

    const lines = this.build(effectiveWidth);
    this.cache = { width: effectiveWidth, lines };
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
    if (!this.densityIndicatorShown || event.width < 90) return undefined;

    const labelWidth = visibleWidth(densityIndicatorLabel(this.current.density));
    if (event.x < event.width - labelWidth) return undefined;

    this.onDensityClick?.();
    return { handled: true };
  }

  private build(width: number): readonly string[] {
    const state = this.current;
    const modelSegment = this.modelSegment();
    const modeSegment = [state.approvalPolicy, state.sandbox].filter(isNonEmpty).join("/");
    const hasStatusBuckets =
      state.contextUsage !== null || (state.rateLimits?.length ?? 0) > 0 || state.plan !== null;

    if (width < 60) {
      const left =
        hasStatusBuckets && state.contextUsage !== null
          ? [modelSegment, this.contextSegment(state.contextUsage, true)].filter(isNonEmpty).join(NARROW_SEPARATOR)
          : this.legacyCoreLine(modelSegment, width);
      return [this.pad(truncateToWidth(left, width, "…", true), width)];
    }

    const showDensity = width >= 90;
    const indicator = densityIndicatorLabel(state.density);
    this.densityIndicatorShown = showDensity;
    const right = showDensity ? indicator : "";

    const fixed = [modelSegment, showDensity ? modeSegment : ""].filter(isNonEmpty);
    const fixedWidth =
      fixed.reduce((sum, segment) => sum + visibleWidth(segment), 0) +
      SEPARATOR.length * Math.max(0, fixed.length - 1);
    const reserved = right === "" ? 0 : visibleWidth(right) + 2;
    const cwdBudget = Math.max(6, width - fixedWidth - reserved - (fixed.length > 0 ? SEPARATOR.length : 0));

    const segments = [...fixed, this.cwdSegment(cwdBudget)].filter(isNonEmpty);
    const firstLine = composeRow(segments.join(SEPARATOR), right, width);
    const secondLine = composeRow(this.secondLine(width, hasStatusBuckets), dim("/quit 退出"), width);
    return [firstLine, secondLine];
  }

  private legacyCoreLine(modelSegment: string, width: number): string {
    return [modelSegment, this.cwdSegment(Math.max(6, width - visibleWidth(modelSegment) - NARROW_SEPARATOR.length))]
      .filter(isNonEmpty)
      .join(NARROW_SEPARATOR);
  }

  private secondLine(width: number, hasStatusBuckets: boolean): string {
    if (!hasStatusBuckets) return this.activityLine(this.current);

    const state = this.current;
    const buckets: string[] = [];
    if (state.contextUsage !== null) buckets.push(this.contextSegment(state.contextUsage));
    if (width >= 90 && state.rateLimits !== null && state.rateLimits.length > 0) {
      buckets.push(this.rateSegment(state.rateLimits));
    }
    if (state.plan !== null) buckets.push(this.theme.dimText(formatPlanSummary(state.plan)));
    if (state.activity === "running") buckets.push(dim(`${state.spinner} 运行中`));
    if (state.cardMode === true) buckets.push(this.theme.accent("选卡中"));
    if (isNonEmpty(state.transient)) buckets.push(state.transient);
    return buckets.join(SEPARATOR);
  }

  private contextSegment(usage: ContextUsage, compact = false): string {
    const text = compact
      ? formatContextUsageCompact(usage, this.current.contextIndicator)
      : formatContextUsage(usage, this.current.contextIndicator);
    if (this.current.contextIndicator === "ring") {
      return `${this.theme.accent(text.slice(0, 1))}${this.theme.dimText(text.slice(1))}`;
    }
    const fill = contextBarFill(usage);
    const bar = text.slice(0, 10);
    return `${this.theme.accent(bar.slice(0, fill))}${this.theme.muted(bar.slice(fill))}${this.theme.dimText(text.slice(10))}`;
  }

  private rateSegment(windows: readonly RateWindowSummary[]): string {
    return windows
      .map((window) => {
        const text = formatRateWindow(window);
        switch (rateSeverity(window.remainingPercent)) {
          case "critical":
            return this.theme.red(text);
          case "warn":
            return this.theme.amber(text);
          default:
            return this.theme.dimText(text);
        }
      })
      .join(this.theme.muted(" · "));
  }

  private modelSegment(): string {
    const parts = [this.current.model ?? "—", this.current.reasoningEffort].filter(isNonEmpty);
    return parts.join(" · ");
  }

  private cwdSegment(budget: number): string {
    const { cwd, homeDir, branch } = this.current;
    if (cwd === "") return "";

    const branchSuffix = branch === null || branch === "" ? "" : ` (${branch})`;
    // Prefer path + branch; if the pair does not fit, spend the whole budget on the path
    // rather than truncating the path to make room for a branch nobody can read.
    if (branchSuffix !== "") {
      const withBranch = `${shortenPath(cwd, homeDir, Math.max(6, budget - visibleWidth(branchSuffix)))}${branchSuffix}`;
      if (visibleWidth(withBranch) <= budget) return withBranch;
    }
    return shortenPath(cwd, homeDir, budget);
  }

  private activityLine(state: FooterState): string {
    const activity = state.activity === "running" ? `${state.spinner} 运行中` : "空闲";
    const thread = state.threadId === null ? "Thread —" : `Thread ${shortenThreadId(state.threadId)}`;
    const badge = state.cardMode === true ? this.theme.accent("选卡中") : "";
    const parts = [thread, activity, badge, state.transient].filter(isNonEmpty);
    return parts.join(" · ");
  }

  private pad(line: string, width: number): string {
    return truncateToWidth(line, width, "", true);
  }
}

/** Greedily shortens a path, keeping the trailing segments that identify it. */
export function shortenPath(path: string, homeDir: string, maxWidth = 40): string {
  const normalized = path.replace(/\/+$/, "") || "/";
  const tilde =
    homeDir !== "" && (normalized === homeDir || normalized.startsWith(`${homeDir}/`))
      ? `~${normalized.slice(homeDir.length)}`
      : normalized;

  if (visibleWidth(tilde) <= maxWidth) return tilde;

  const parts = tilde.split("/").filter((part) => part !== "");
  for (let keep = parts.length - 1; keep >= 1; keep--) {
    const candidate = `…/${parts.slice(-keep).join("/")}`;
    if (visibleWidth(candidate) <= maxWidth) return candidate;
  }
  return truncateToWidth(tilde, maxWidth, "…");
}

/** `01a2c761-9004-…` → `01a2c761`. */
export function shortenThreadId(threadId: string): string {
  const [head] = threadId.split("-");
  return head && head.length > 0 ? head : threadId;
}

/** Re-exported so `app.ts` keeps importing the preset type from the footer. */
export type { DensityPreset } from "./density.js";

/**
 * Places `left` and `right` on one row, truncating `left` (the disposable side) first and
 * dropping `right` only when not even one cell of it fits. Result is padded to `width`.
 */
function composeRow(left: string, right: string, width: number): string {
  if (right === "") return truncateToWidth(left, width, "…", true);

  const rightWidth = visibleWidth(right);
  if (width - rightWidth < 1) return truncateToWidth(left, width, "…", true);

  const leftBudget = Math.max(0, width - rightWidth - 1);
  const leftText = truncateToWidth(left, leftBudget, "…", false);
  const padding = Math.max(1, width - visibleWidth(leftText) - rightWidth);
  return truncateToWidth(`${leftText}${" ".repeat(padding)}${right}`, width, "", true);
}

function isNonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

// Keep the label map used by tests and other callers in one place.
export { DENSITY_LABELS };
export type { ContextIndicator, ContextUsage, PlanSummary, RateWindowSummary } from "./footer-segments.js";