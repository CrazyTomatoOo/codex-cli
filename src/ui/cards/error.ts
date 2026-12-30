import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";

export interface ErrorCardOptions extends Omit<BaseCardOptions, "autoOpen" | "kind"> {
  readonly message: string;
  readonly details?: string;
}

/**
 * Turn failure / error card (`timeline-layout.md` §2.6): red bordered, header carries the
 * error message, diagnostics expand on header click.
 */
export class ErrorCard extends BaseCard {
  private readonly message: string;
  private details: string;
  private document: FullViewDocument | undefined;

  constructor(options: ErrorCardOptions) {
    super({ ...options, kind: "error", autoOpen: () => false });
    this.message = options.message;
    this.details = options.details ?? "";
  }

  setDetails(details: string): void {
    this.details = details;
    this.contentChanged();
  }

  protected override headerLeft(): string {
    return `✗ Turn 失败 · ${this.message}`;
  }

  protected override bodyLines(innerWidth: number): readonly string[] {
    const theme = this.context.theme;
    if (!this.isExpanded()) return [];
    if (this.details === "") return [theme.muted("无更多诊断信息")];

    const rows: string[] = [];
    for (const sourceLine of this.details.split("\n")) {
      if (sourceLine === "") rows.push("");
      else rows.push(...wrapTextWithAnsi(sourceLine, innerWidth));
    }
    return rows;
  }

  plainText(): string {
    const head = `Turn 失败 · ${this.message}`;
    return this.details === "" ? head : `${head}\n\n${this.details}`;
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: "Turn 失败",
      wrapDefault: true,
      lines: () => [this.message, ...(this.details === "" ? [] : ["", ...this.details.split("\n")])],
      plainText: () => this.plainText(),
    };
    return this.document;
  }
}