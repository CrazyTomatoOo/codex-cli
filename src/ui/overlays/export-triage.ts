import { matchesKey, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { BUILTIN_PALETTES, createTheme } from "../../render/palette.js";

/**
 * Pre-export failure triage (`search-and-export.md` §3.2).
 *
 * A failed history pull must never end in a silently truncated archive, so the user chooses:
 * `r` retries the remaining pages, `p` exports the already-loaded turns with a prominent
 * incomplete warning, `c`/`Esc` cancels without writing anything.
 */
export type ExportTriageChoice = "retry" | "partial" | "cancel";

export interface ExportTriageOptions {
  readonly loadedTurns: number;
  readonly message: string;
  readonly onChoose: (choice: ExportTriageChoice) => void;
  readonly theme?: Theme;
}

export const exportTriageHeadline = "历史未拉全";

export class ExportTriageOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly loadedTurns: number;
  private readonly message: string;
  private readonly onChooseCallback: (choice: ExportTriageChoice) => void;
  private readonly theme: Theme;

  constructor(options: ExportTriageOptions) {
    this.loadedTurns = options.loadedTurns;
    this.message = options.message;
    this.onChooseCallback = options.onChoose;
    this.theme = options.theme ?? createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "c" || matchesKey(data, "ctrl+c")) {
      this.onChooseCallback("cancel");
      return;
    }
    if (data === "r") {
      this.onChooseCallback("retry");
      return;
    }
    if (data === "p") {
      this.onChooseCallback("partial");
    }
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (safeWidth < 8) return [truncateToWidth(exportTriageHeadline, safeWidth, "", true)];

    const inner = safeWidth - 2;
    const contentWidth = Math.max(1, safeWidth - 4);
    const messageRows = wrapTextWithAnsi(this.message, contentWidth).map((row) => this.row(row, contentWidth));
    const prompt = `${this.theme.accent("[r] 重试拉取")}  ${this.theme.accent(
      `[p] 仍导出已加载的 ${String(this.loadedTurns)} 轮（文件内标注不完整）`,
    )}  ${this.theme.accent("[c] 取消")}`;
    const promptRows = wrapTextWithAnsi(prompt, contentWidth).map((row) => this.row(row, contentWidth));
    return [
      this.topBorder(`─ ${exportTriageHeadline} `, inner),
      ...messageRows,
      ...promptRows,
      this.bottomBorder(inner),
    ];
  }

  private row(content: string, contentWidth: number): string {
    return `${this.theme.border("│")} ${truncateToWidth(content, contentWidth, "…", true)} ${this.theme.border("│")}`;
  }

  private topBorder(label: string, inner: number): string {
    const remaining = Math.max(0, inner - label.length);
    return `${this.theme.border("╭")}${this.theme.border(label)}${this.theme.border(`${"─".repeat(remaining)}╮`)}`;
  }

  private bottomBorder(inner: number): string {
    return `${this.theme.border("╰")}${this.theme.border("─".repeat(inner))}${this.theme.border("╯")}`;
  }
}