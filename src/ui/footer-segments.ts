/**
 * Pure formatting for the second footer row (`timeline-layout.md` §5):
 * context usage always labelled `已用`, rate limits always labelled `剩`, plan progress.
 */

export type ContextIndicator = "bar" | "ring";

export interface ContextUsage {
  readonly usedTokens: number;
  readonly totalTokens: number;
}

export interface RateWindowSummary {
  readonly label: string;
  readonly remainingPercent: number;
}

export interface PlanSummary {
  readonly completed: number;
  readonly total: number;
  readonly currentStep: string | null;
}

export function formatTokenCount(tokens: number): string {
  if (tokens < 1_000) return String(Math.max(0, Math.round(tokens)));
  if (tokens < 1_000_000) {
    const value = tokens / 1_000;
    return `${trimTrailingZero(value.toFixed(1))}k`;
  }
  return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}M`;
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

export function contextPercent(usage: ContextUsage): number {
  if (usage.totalTokens <= 0) return 0;
  return clampPercent((usage.usedTokens / usage.totalTokens) * 100);
}

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** Number of filled cells in the 10-cell `bar` indicator. */
export function contextBarFill(usage: ContextUsage): number {
  return Math.min(10, Math.round(contextPercent(usage) / 10));
}

export function contextRingGlyph(usage: ContextUsage): string {
  const percent = contextPercent(usage);
  if (percent <= 0) return "○";
  if (percent <= 25) return "◔";
  if (percent <= 50) return "◑";
  if (percent <= 75) return "◕";
  return "●";
}

/** `██████████ 45.2k/272k · 17% 已用` or `◔ 45.2k/272k · 17% 已用`. */
export function formatContextUsage(usage: ContextUsage, indicator: ContextIndicator): string {
  const tokens = `${formatTokenCount(usage.usedTokens)}/${formatTokenCount(usage.totalTokens)}`;
  const suffix = `${tokens} · ${String(contextPercent(usage))}% 已用`;
  if (indicator === "ring") return `${contextRingGlyph(usage)} ${suffix}`;
  const fill = contextBarFill(usage);
  return `${"█".repeat(fill)}${"░".repeat(10 - fill)} ${suffix}`;
}

/** Narrow-terminal variant: keeps the indicator and the mandatory 已用 label, drops tokens. */
export function formatContextUsageCompact(usage: ContextUsage, indicator: ContextIndicator): string {
  const suffix = `${String(contextPercent(usage))}% 已用`;
  if (indicator === "ring") return `${contextRingGlyph(usage)} ${suffix}`;
  const fill = contextBarFill(usage);
  return `${"█".repeat(fill)}${"░".repeat(10 - fill)} ${suffix}`;
}

export function formatRateWindow(window: RateWindowSummary): string {
  const remaining = Math.min(100, Math.max(0, Math.round(window.remainingPercent)));
  return `${window.label} 剩 ${String(remaining)}%`;
}

/** `Plan 2/5 · 前 18 字`. */
export function formatPlanSummary(plan: PlanSummary): string {
  const head = `Plan ${String(plan.completed)}/${String(plan.total)}`;
  if (plan.currentStep === null || plan.currentStep.trim() === "") return head;
  return `${head} · ${trimCharacters(plan.currentStep, 18)}`;
}

/** First `count` grapheme-ish characters (code points) plus an ellipsis when cut. */
export function trimCharacters(text: string, count: number): string {
  const characters = Array.from(text.trim());
  if (characters.length <= count) return characters.join("");
  return `${characters.slice(0, count).join("")}…`;
}

/** Remaining-percent severity used by the footer colouring. */
export function rateSeverity(remainingPercent: number): "critical" | "warn" | "normal" {
  if (remainingPercent < 5) return "critical";
  if (remainingPercent < 20) return "warn";
  return "normal";
}