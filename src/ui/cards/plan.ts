import { Markdown } from "@earendil-works/pi-tui";

import { bold } from "../../render/styles.js";
import { createMarkdownThemeFrom } from "../../render/palette.js";
import { createHighlightCode } from "../../render/highlight.js";
import type { Theme } from "../../render/palette.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";
import { wrapPlainLines } from "./card-text.js";

export type PlanStepStatus = "pending" | "inProgress" | "completed";

export interface PlanStepView {
  readonly step: string;
  readonly status: PlanStepStatus;
}

export interface PlanCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly steps?: readonly PlanStepView[];
  readonly explanation?: string | null;
}

/**
 * Plan card (`timeline-layout.md` §5): updated in place per `turn/plan/updated`, steps use
 * ✔ / ▸ / ○, and more than eight completed steps fold into one expandable summary line.
 */
export class PlanCard extends BaseCard {
  private steps: PlanStepView[] = [];
  private explanation: string | null = null;
  private document: FullViewDocument | undefined;

  constructor(options: PlanCardOptions) {
    super({ ...options, kind: "purple", autoOpen: () => false });
    this.setPlan({ steps: options.steps ?? [], explanation: options.explanation ?? null }, { initial: true });
  }

  get completedCount(): number {
    return this.steps.filter((step) => step.status === "completed").length;
  }

  get totalCount(): number {
    return this.steps.length;
  }

  /** The in-progress step, used by the footer's `当前步骤前 18 字`. */
  get currentStep(): string | null {
    return this.steps.find((step) => step.status === "inProgress")?.step ?? null;
  }

  setPlan(
    plan: { readonly steps: readonly PlanStepView[]; readonly explanation?: string | null },
    options: { readonly initial?: boolean } = {},
  ): void {
    this.steps = plan.steps.map((step) => ({ step: step.step, status: step.status }));
    if (plan.explanation !== undefined) this.explanation = plan.explanation;
    if (options.initial === true) return;
    this.contentChanged();
  }

  protected override headerLeft(): string {
    return "计划";
  }

  protected override headerRight(): string {
    return this.context.theme.muted(`${String(this.completedCount)}/${String(this.totalCount)}`);
  }

  protected override bodyLines(): readonly string[] {
    const theme = this.context.theme;
    if (this.steps.length === 0) return [theme.muted("暂无计划")];

    const rows: string[] = [];
    const fold = this.completedCount > 8 && !this.isExpanded();
    if (fold) {
      rows.push(`${theme.green("✔")} ${theme.muted(`已折叠 ${String(this.completedCount)} 个已完成步骤（展开查看）`)}`);
    }

    for (const step of this.steps) {
      if (fold && step.status === "completed") continue;
      rows.push(`${stepIcon(step.status, theme)} ${stepText(step, theme)}`);
    }
    return rows;
  }

  protected override footerText(): string {
    return this.explanation ?? "";
  }

  plainText(): string {
    const rows = [`计划 ${String(this.completedCount)}/${String(this.totalCount)}`];
    for (const step of this.steps) rows.push(`${stepIconPlain(step.status)} ${step.step}`);
    if (this.explanation !== null && this.explanation !== "") rows.push("", this.explanation);
    return rows.join("\n");
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: "计划",
      wrapDefault: true,
      lines: () => {
        const rows = this.steps.map((step) => `${stepIconPlain(step.status)} ${step.step}`);
        if (this.explanation !== null && this.explanation !== "") rows.push("", this.explanation);
        return rows;
      },
      plainText: () => this.plainText(),
    };
    return this.document;
  }
}

function stepIcon(status: PlanStepStatus, theme: Theme): string {
  switch (status) {
    case "completed":
      return theme.green("✔");
    case "inProgress":
      return bold(theme.accent("▸"));
    case "pending":
    default:
      return theme.muted("○");
  }
}

function stepText(step: PlanStepView, theme: Theme): string {
  switch (step.status) {
    case "completed":
      return theme.muted(step.step);
    case "inProgress":
      return bold(theme.accent(step.step));
    case "pending":
    default:
      return theme.muted(step.step);
  }
}

function stepIconPlain(status: PlanStepStatus): string {
  return status === "completed" ? "✔" : status === "inProgress" ? "▸" : "○";
}

export interface PlanTextCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly text: string;
}

/** A plain-text `{type:"plan", text}` item renders as a Markdown text card (spec §5). */
export class PlanTextCard extends BaseCard {
  private source: string;
  private markdown: Markdown;

  constructor(options: PlanTextCardOptions) {
    super({ ...options, autoOpen: () => false });
    this.source = options.text;
    this.markdown = new Markdown(options.text, 0, 0, createMarkdownThemeFrom(options.context.theme, { highlightCode: createHighlightCode(options.context.theme) }));
  }

  setText(text: string): void {
    if (text === this.source) return;
    this.source = text;
    this.markdown = new Markdown(text, 0, 0, createMarkdownThemeFrom(this.context.theme, { highlightCode: createHighlightCode(this.context.theme) }));
    this.contentChanged();
  }

  protected override headerLeft(): string {
    return "计划";
  }

  protected override bodyLines(innerWidth: number): readonly string[] {
    return this.markdown.render(innerWidth);
  }

  plainText(): string {
    return this.source;
  }

  override fullViewDocument(): FullViewDocument {
    return {
      title: "计划",
      wrapDefault: true,
      lines: () => this.source.split("\n"),
      plainText: () => this.source,
    };
  }

  override invalidate(): void {
    super.invalidate();
    this.markdown.invalidate();
  }
}