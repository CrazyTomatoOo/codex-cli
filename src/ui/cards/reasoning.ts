import { italic } from "../../render/styles.js";
import { densitySpec } from "../density.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";
import { firstSentence, wrapPlainLines } from "./card-text.js";

/**
 * Segment model for `reasoning` items.
 *
 * `summaryPartAdded` and `summaryTextDelta` may arrive in **any order** and deltas carry a
 * `summaryIndex`; keys are therefore per-index slots, not an append-only string.
 */
export class ReasoningSummaryModel {
  private readonly parts = new Map<number, string>();
  private raw = "";

  partAdded(index: number): void {
    if (!this.parts.has(index)) this.parts.set(index, "");
  }

  textDelta(index: number, delta: string): void {
    this.parts.set(index, (this.parts.get(index) ?? "") + delta);
  }

  /** Authoritative `item/completed.summary` array. */
  setSummary(summary: readonly string[]): void {
    this.parts.clear();
    summary.forEach((part, index) => this.parts.set(index, part));
  }

  /** Authoritative `item/completed.content` array (raw reasoning). */
  setRaw(content: readonly string[]): void {
    this.raw = content.join("\n");
  }

  rawDelta(delta: string): void {
    this.raw += delta;
  }

  /** Sorted non-empty segments; empty placeholders still count toward `N 段`. */
  segments(): readonly { readonly index: number; readonly text: string }[] {
    return [...this.parts.entries()]
      .filter(([, text]) => text !== "")
      .sort(([left], [right]) => left - right)
      .map(([index, text]) => ({ index, text }));
  }

  get count(): number {
    return this.parts.size;
  }

  get rawText(): string {
    return this.raw;
  }

  firstText(): string {
    return this.segments()[0]?.text ?? "";
  }
}

export interface ReasoningCardOptions extends Omit<BaseCardOptions, "chrome" | "autoOpen"> {}

/**
 * Reasoning Summary as a left-quote block (never a framed card), spec §2.1:
 * compact = one 40-character first summary line, standard = all summaries,
 * verbose = all summaries plus the raw reasoning under `原始推理`.
 */
export class ReasoningCard extends BaseCard {
  readonly summary = new ReasoningSummaryModel();
  private document: FullViewDocument | undefined;

  constructor(options: ReasoningCardOptions) {
    super({
      ...options,
      chrome: "quote",
      autoOpen: (density) => density !== "compact",
    });
  }

  partAdded(index: number): void {
    this.summary.partAdded(index);
    this.contentChanged();
  }

  summaryDelta(index: number, delta: string): void {
    this.summary.textDelta(index, delta);
    this.contentChanged();
  }

  setSummary(summary: readonly string[]): void {
    this.summary.setSummary(summary);
    this.contentChanged();
  }

  rawDelta(delta: string): void {
    this.summary.rawDelta(delta);
    this.contentChanged();
  }

  setRaw(content: readonly string[]): void {
    this.summary.setRaw(content);
    this.contentChanged();
  }

  /** Applies the authoritative payload from `item/completed`. */
  update(patch: { readonly summary?: readonly string[]; readonly content?: readonly string[] }): void {
    if (patch.summary !== undefined) this.summary.setSummary(patch.summary);
    if (patch.content !== undefined) this.summary.setRaw(patch.content);
    this.contentChanged();
  }

  protected override headerLeft(): string {
    return this.context.theme.reasoningText(`思考过程 · ${String(this.summary.count)} 段`);
  }

  protected override bodyLines(innerWidth: number, expanded: boolean): readonly string[] {
    const density = this.context.density;
    const segments = this.summary.segments();

    const weak = (text: string): string => italic(this.context.theme.reasoningText(text));

    if (!expanded) {
      return segments.length === 0
        ? []
        : [weak(firstSentence(this.summary.firstText(), densitySpec(density).reasoningCompactChars))];
    }

    const rows: string[] = [];
    segments.forEach((segment, index) => {
      if (index > 0) rows.push("");
      rows.push(...wrapPlainLines(segment.text, innerWidth).map(weak));
    });

    if (density === "verbose" && this.summary.rawText !== "") {
      if (rows.length > 0) rows.push("");
      rows.push(this.context.theme.muted("原始推理"));
      rows.push(...wrapPlainLines(this.summary.rawText, innerWidth).slice(0, 200).map((line) => italic(this.context.theme.dimText(line))));
    }
    return rows;
  }

  plainText(): string {
    const summaries = this.summary
      .segments()
      .map((segment) => segment.text)
      .join("\n\n");
    const raw = this.summary.rawText;
    return raw === "" ? summaries : `${summaries}\n\n原始推理\n${raw}`;
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: "思考过程",
      wrapDefault: true,
      lines: () => this.fullViewLines(),
      plainText: () => this.plainText(),
    };
    return this.document;
  }

  private fullViewLines(): readonly string[] {
    const rows: string[] = [];
    for (const segment of this.summary.segments()) {
      if (rows.length > 0) rows.push("");
      rows.push(...segment.text.split("\n"));
    }
    if (this.summary.rawText !== "") {
      if (rows.length > 0) rows.push("");
      rows.push("原始推理", ...this.summary.rawText.split("\n"));
    }
    return rows;
  }
}