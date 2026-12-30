import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, dim } from "../render/styles.js";

/**
 * The fixed footer under the Editor.
 *
 * Layout contract (`timeline-layout.md` §5): two rows, and **every row satisfies
 * `visibleWidth <= width` and never wraps** — a wrapping footer would change the layout
 * height mid-stream and make the timeline jump.
 *
 * Adaptive rules:
 * - width >= 90: `model · effort │ approval/sandbox │ cwd (branch)` + right-aligned density;
 * - 60 <= width < 90: drop the secondary buckets and the density indicator;
 * - width < 60: squeeze to a single core row (model + cwd).
 *
 * Row 2 currently carries Thread id and activity because context usage, rate limits and
 * the Plan summary arrive with tickets #16/#22; the composed row shape is already
 * truncation-safe so they can be added without changing the invariant.
 */

export type DensityPreset = "compact" | "standard" | "verbose";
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
}

const DENSITY_LABELS: Record<DensityPreset, string> = {
  compact: "紧凑",
  standard: "标准",
  verbose: "详细",
};

const SEPARATOR = "  │  ";
const NARROW_SEPARATOR = "  ·  ";

export class Footer implements Component {
  private current: FooterState;
  private readonly palette: Palette;
  private cache: { width: number; lines: readonly string[] } | undefined;

  constructor(initial: Partial<FooterState> & { cwd: string }, options: { palette?: Palette } = {}) {
    this.palette = options.palette ?? defaultPalette;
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
      ...initial,
    };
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

  private build(width: number): readonly string[] {
    const state = this.current;
    const modelSegment = this.modelSegment();
    const modeSegment = [state.approvalPolicy, state.sandbox].filter(isNonEmpty).join("/");

    if (width < 60) {
      const left = [modelSegment, this.cwdSegment(width - visibleWidth(modelSegment) - NARROW_SEPARATOR.length)]
        .filter(isNonEmpty)
        .join(NARROW_SEPARATOR);
      return [this.pad(truncateToWidth(left, width, "…", true), width)];
    }

    const showDensity = width >= 90;
    const density = `密度:${DENSITY_LABELS[state.density]}`;
    const right = showDensity ? density : "";

    const fixed = [modelSegment, showDensity ? modeSegment : ""].filter(isNonEmpty);
    const fixedWidth =
      fixed.reduce((sum, segment) => sum + visibleWidth(segment), 0) + SEPARATOR.length * Math.max(0, fixed.length - 1);
    const reserved = right === "" ? 0 : visibleWidth(right) + 2;
    const cwdBudget = Math.max(6, width - fixedWidth - reserved - (fixed.length > 0 ? SEPARATOR.length : 0));

    const segments = [...fixed, this.cwdSegment(cwdBudget)].filter(isNonEmpty);
    const firstLine = composeRow(segments.join(SEPARATOR), right, width);
    const secondLine = composeRow(this.activityLine(state), dim("/quit 退出"), width);

    return [firstLine, secondLine];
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
    const parts = [thread, activity, state.transient].filter(isNonEmpty);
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