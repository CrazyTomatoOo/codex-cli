import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, dim } from "../../render/styles.js";

/**
 * Restore-conflict triage modal (`lifecycle-and-resume.md` §4.4).
 *
 * - `active-writer`: fork a copy / view history read-only / cancel.
 * - `modelProviderMismatch`: retry with the current provider / fork a copy / read-only.
 *
 * Esc always cancels (the caller keeps the current session untouched); number keys are
 * shortcuts for the corresponding option.
 */

export type ConflictVariant = "active-writer" | "provider-mismatch";
export type ConflictChoice = "fork" | "read-only" | "cancel" | "retry";

export interface ConflictOption {
  readonly choice: ConflictChoice;
  readonly label: string;
  readonly description: string;
}

export const CONFLICT_OPTIONS: Record<ConflictVariant, readonly ConflictOption[]> = {
  "active-writer": [
    { choice: "fork", label: "分叉一份副本继续", description: "创建副本并在新会话中继续" },
    { choice: "read-only", label: "只读查看历史", description: "不获取写锁，仅浏览已有内容" },
    { choice: "cancel", label: "取消", description: "保持当前会话不变" },
  ],
  "provider-mismatch": [
    { choice: "retry", label: "以当前 provider 重试恢复", description: "显式传入当前 provider 重试" },
    { choice: "fork", label: "分叉副本继续", description: "创建副本并在新会话中继续" },
    { choice: "read-only", label: "只读查看历史", description: "不获取写锁，仅浏览已有内容" },
  ],
};

export interface ConflictDialogOptions {
  variant: ConflictVariant;
  message: string;
  onChoice: (choice: ConflictChoice) => void;
  palette?: Palette;
}

export class ConflictDialog implements Component {
  private readonly variant: ConflictVariant;
  private readonly message: string;
  private readonly onChoice: (choice: ConflictChoice) => void;
  private readonly palette: Palette;
  private selected = 0;

  constructor(options: ConflictDialogOptions) {
    this.variant = options.variant;
    this.message = options.message;
    this.onChoice = options.onChoice;
    this.palette = options.palette ?? defaultPalette;
  }

  get options(): readonly ConflictOption[] {
    return CONFLICT_OPTIONS[this.variant];
  }

  get selectedIndex(): number {
    return this.selected;
  }

  get title(): string {
    return this.variant === "active-writer" ? "会话正在被另一个进程使用" : "会话的模型 provider 与当前配置不一致";
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (data === "\x1b") {
      this.onChoice("cancel");
      return;
    }
    if (data === "\x1b[A") {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (data === "\x1b[B") {
      this.selected = Math.min(this.options.length - 1, this.selected + 1);
      return;
    }
    if (data === "\r" || data === "\n") {
      const option = this.options[this.selected];
      if (option !== undefined) this.onChoice(option.choice);
      return;
    }
    if (data === "1" || data === "2" || data === "3") {
      const option = this.options[Number(data) - 1];
      if (option !== undefined) this.onChoice(option.choice);
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    // Choice rows are the lines after the title/message block; pressing any of them selects.
    const index = event.y - this.headerLineCount();
    if (index < 0 || index >= this.options.length) return undefined;
    const option = this.options[index];
    if (option !== undefined) this.onChoice(option.choice);
    return { handled: true };
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(24, Math.floor(width));
    const inner = effectiveWidth - 2;
    const margin = this.palette.border("│");
    const content = (text: string): string => `${margin}${truncateToWidth(text, inner, "", true)}${margin}`;

    const lines: string[] = [this.frameTop(inner)];
    lines.push(content(this.palette.warn(` ${this.title}`)));
    const messageWidth = Math.max(1, inner - 2);
    for (const wrapped of wrapTextWithAnsi(this.message, messageWidth)) {
      lines.push(content(dim(` ${wrapped}`)));
    }
    lines.push(this.palette.border("├" + "─".repeat(inner) + "┤"));
    this.options.forEach((option, index) => {
      const marker = index === this.selected ? this.palette.accent("▸ ") : "  ";
      const number = dim(`${index + 1}.`);
      lines.push(content(`${marker}${number} ${option.label}`));
      lines.push(content(`     ${dim(option.description)}`));
    });
    lines.push(this.bottomBorder(inner));
    return lines;
  }

  private headerLineCount(): number {
    return 2 + wrapTextWithAnsi(this.message, 40).length;
  }

  private frameTop(inner: number): string {
    const label = `${this.palette.accent(" 恢复会话")}${dim(" · 需要选择")} `;
    const labelWidth = visibleWidth(label);
    if (labelWidth >= inner) {
      return this.palette.border("╭") + truncateToWidth(label, inner, "…", true) + this.palette.border("╮");
    }
    return this.palette.border("╭") + label + this.palette.border("─".repeat(inner - labelWidth) + "╮");
  }

  private bottomBorder(inner: number): string {
    const hints = dim(" ↑↓ 选择 · Enter 确认 · 1/2/3 快捷 · Esc 取消 ");
    const hintsWidth = visibleWidth(hints);
    if (hintsWidth >= inner) {
      return this.palette.border("╰") + truncateToWidth(hints, inner, "…", true) + this.palette.border("╯");
    }
    return this.palette.border("╰") + hints + this.palette.border("─".repeat(inner - hintsWidth) + "╯");
  }
}
