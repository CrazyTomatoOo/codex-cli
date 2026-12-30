/**
 * The three information-density presets and their budget table.
 *
 * Source of truth: `docs/spec/timeline-layout.md` §3. The numbers below are the spec's
 * table transcribed 1:1; cards read them instead of hard-coding a preview length.
 */

export type DensityPreset = "compact" | "standard" | "verbose";

export const DENSITY_PRESETS: readonly DensityPreset[] = ["compact", "standard", "verbose"];

export const DENSITY_LABELS: Record<DensityPreset, string> = {
  compact: "紧凑",
  standard: "标准",
  verbose: "详细",
};

export interface DensitySpec {
  /** Command output tail lines (successful or still running). */
  readonly commandOutputTail: number;
  /** Failed command tail lines (compact/standard/verbose = 10/40/150). */
  readonly commandFailureTail: number;
  /** Manually expanded command output cap, per the prototype's "pinned-open up to 200". */
  readonly commandExpandedTail: number;
  readonly reasoning: "collapsed" | "expanded" | "expanded-raw";
  /** Compact body line for the reasoning summary quote block. */
  readonly reasoningCompactChars: number;
  readonly mcpParamLines: number;
  readonly mcpResultLines: number;
  readonly mcpExpandedResultLines: number;
  readonly webSearchResults: number;
  /** Diff budgets are consumed by ticket #19; kept here so the table stays in one place. */
  readonly diffSingleFileBudget: number;
}

export const DENSITY_SPECS: Record<DensityPreset, DensitySpec> = {
  compact: {
    commandOutputTail: 5,
    commandFailureTail: 10,
    commandExpandedTail: 200,
    reasoning: "collapsed",
    reasoningCompactChars: 40,
    mcpParamLines: 1,
    mcpResultLines: 0,
    mcpExpandedResultLines: 60,
    webSearchResults: 0,
    diffSingleFileBudget: 10,
  },
  standard: {
    commandOutputTail: 15,
    commandFailureTail: 40,
    commandExpandedTail: 200,
    reasoning: "expanded",
    reasoningCompactChars: 40,
    mcpParamLines: 2,
    mcpResultLines: 8,
    mcpExpandedResultLines: 120,
    webSearchResults: 3,
    diffSingleFileBudget: 80,
  },
  verbose: {
    commandOutputTail: 80,
    commandFailureTail: 150,
    commandExpandedTail: 200,
    reasoning: "expanded-raw",
    reasoningCompactChars: 40,
    mcpParamLines: 15,
    mcpResultLines: 30,
    mcpExpandedResultLines: 200,
    webSearchResults: 20,
    diffSingleFileBudget: 400,
  },
};

/** Alias used by callers that think of the table by this name. */
export const DENSITY_TABLE = DENSITY_SPECS;

export function isDensityPreset(value: unknown): value is DensityPreset {
  return value === "compact" || value === "standard" || value === "verbose";
}

/** Cycles compact → standard → verbose → compact (the footer indicator and F5 use this). */
export function nextDensity(preset: DensityPreset): DensityPreset {
  const index = DENSITY_PRESETS.indexOf(preset);
  return DENSITY_PRESETS[(index + 1) % DENSITY_PRESETS.length] ?? "standard";
}

export function densitySpec(preset: DensityPreset): DensitySpec {
  return DENSITY_SPECS[preset];
}

/** `密度:标准` — plain text, no background block (spec §5). */
export function densityIndicatorLabel(preset: DensityPreset): string {
  return `密度:${DENSITY_LABELS[preset]}`;
}