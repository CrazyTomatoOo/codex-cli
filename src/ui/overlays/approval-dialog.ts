import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { dim } from "../../render/styles.js";

/**
 * Shared chrome and interaction for the three approval modals
 * (`interaction-approvals-steer.md` §1, `timeline-layout.md` §6):
 *
 * - self-drawn rounded amber frame (pi-tui overlays have no border option);
 * - a vertical decision list (hotkey badge + name + dim consequence), `↑↓` + Enter,
 *   letter/number hotkeys, mouse click, and a default highlight on `accept`;
 * - in-place full view: `v` swaps a self-sliced body into the same dialog, `Esc` there
 *   returns to the preview and only the second `Esc` answers (`cancel` is never on Esc);
 * - the queue's `待处理 N` badge and the `正在中断…` scrim.
 */

export interface ApprovalOption {
  /** Stable action id (`accept`, `acceptForSession`, `decline`, …). */
  readonly id: string;
  /** Single-letter shortcut; `undefined` means "explicit selection only". */
  readonly hotkey?: string;
  readonly label: string;
  readonly description: string;
  /** Protocol result emitted for this entry; returned verbatim. */
  readonly result: unknown;
}

export interface ApprovalDialogBaseOptions {
  readonly theme: Theme;
  /** Total rows the dialog may occupy (75% of the screen, computed by the queue). */
  readonly maxHeight: number;
  readonly pendingCount: () => number;
  readonly requestRender: () => void;
  /** Answer callback: receives the protocol result payload for the chosen entry. */
  readonly onDecide: (result: unknown) => void;
  /** Minimum negative emitted by `Esc` / `Ctrl+C` in the preview state. */
  readonly declineResult: unknown;
}

export abstract class ApprovalDialogBase implements Component {
  readonly capturesViewportInput = true;

  protected readonly theme: Theme;
  protected readonly maxHeight: number;
  protected readonly options: readonly ApprovalOption[];
  protected selected: number;
  protected expandedView = false;
  protected bodyOffset = 0;
  protected interrupting = false;
  protected decided = false;

  private readonly pendingCountCallback: () => number;
  private readonly requestRenderCallback: () => void;
  private readonly onDecideCallback: (result: unknown) => void;
  private readonly decline: unknown;
  private decisionRows: number[] = [];
  private visibleStart = 0;
  private lastInnerWidth = 20;
  private bodyViewportRows = 0;

  constructor(options: ApprovalDialogBaseOptions, choices: readonly ApprovalOption[]) {
    this.theme = options.theme;
    this.maxHeight = Math.max(4, Math.floor(options.maxHeight));
    this.options = choices;
    this.pendingCountCallback = options.pendingCount;
    this.requestRenderCallback = options.requestRender;
    this.onDecideCallback = options.onDecide;
    this.decline = options.declineResult;
    this.selected = defaultSelection(choices);
  }

  invalidate(): void {
    // Rendering is cheap and recomputed each frame from dialog state.
  }

  get expanded(): boolean {
    return this.expandedView;
  }

  get selectedIndex(): number {
    return this.selected;
  }

  /** Switches to the `正在中断…` scrim: buttons stop answering until the request settles. */
  setInterrupting(value: boolean): void {
    if (this.decided) return;
    this.interrupting = value;
    this.requestRenderCallback();
  }

  handleInput(data: string): void {
    if (this.decided || this.interrupting) return;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      if (this.expandedView) this.collapse();
      else this.emit(this.decline);
      return;
    }
    if (data === "v" || matchesKey(data, "v")) {
      this.toggleExpanded();
      return;
    }
    if (this.expandedView) {
      this.handleScroll(data);
      return;
    }
    if (matchesKey(data, "up")) {
      this.selected = Math.max(0, this.selected - 1);
      this.requestRenderCallback();
      return;
    }
    if (matchesKey(data, "down")) {
      this.selected = Math.min(this.options.length - 1, this.selected + 1);
      this.requestRenderCallback();
      return;
    }
    if (matchesKey(data, "enter")) {
      const option = this.options[this.selected];
      if (option !== undefined) this.emit(option.result);
      return;
    }
    if (data.length === 1 && data >= "1" && data <= "9") {
      const option = this.options[Number(data) - 1];
      if (option !== undefined) this.emit(option.result);
      return;
    }
    if (data.length === 1) {
      const option = this.options.find((entry) => entry.hotkey === data.toLowerCase());
      if (option !== undefined) this.emit(option.result);
    }
    // Every other printable key is swallowed here so it can never reach the Editor.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.decided || this.interrupting || this.expandedView) return undefined;
    if (event.type !== "click" || event.button !== "left") return undefined;
    const index = this.decisionRows.indexOf(event.y);
    if (index === -1) return undefined;
    const option = this.options[this.visibleStart + index];
    if (option === undefined) return undefined;
    this.selected = index;
    this.emit(option.result);
    return { handled: true };
  }

  render(width: number): readonly string[] {
    const effectiveWidth = Math.max(20, Math.floor(width));
    const inner = Math.max(1, effectiveWidth - 4);
    this.lastInnerWidth = inner;

    const hintRows = this.maxHeight >= 2 + this.options.length + 1 ? 1 : 0;
    const visible = this.visibleOptions(Math.max(1, this.maxHeight - 2 - hintRows));
    const bodyBudget = Math.max(0, this.maxHeight - 2 - visible.length - hintRows);

    // Fill the body before the hint: the hint reports the real viewport from this frame.
    const body = this.visibleBody(bodyBudget, inner);
    const hint = this.hintRow();
    const lines: string[] = [this.topBorder(effectiveWidth, inner)];

    if (this.interrupting) {
      lines.push(this.content(this.theme.amber("⟳ 正在中断… 等待服务端确认"), inner));
    }
    for (const row of body) lines.push(this.content(row, inner));

    this.decisionRows = [];
    visible.forEach((option, index) => {
      this.decisionRows.push(lines.length);
      lines.push(this.content(this.decisionRow(option, option === this.options[this.selected]), inner));
      void index;
    });

    if (hintRows === 1) lines.push(this.content(dim(hint), inner));
    lines.push(this.bottomBorder(effectiveWidth));

    return lines.map((line) => truncateToWidth(line, effectiveWidth, "", true));
  }

  // ── dialog-specific content ────────────────────────────────────────────────

  protected abstract title(): string;

  /** Extra header text placed after the title (e.g. `需本人一次性确认`). */
  protected qualifier(): string | undefined {
    return undefined;
  }

  /** Preview body (already bounded by the dialog, e.g. first 12 command lines). */
  protected abstract previewBody(width: number): readonly string[];

  /** Full body revealed by `v`; the base slices it into the dialog viewport. */
  protected abstract fullBody(width: number): readonly string[];

  protected decisionRow(option: ApprovalOption, selected: boolean): string {
    const marker = selected && !this.interrupting ? this.theme.accent("▸ ") : "  ";
    const badge = option.hotkey === undefined ? "[ ]" : `[${option.hotkey}]`;
    const label = selected ? this.theme.text(option.label) : option.label;
    return `${marker}${dim(badge)} ${label} ${dim(`· ${option.description}`)}`;
  }

  protected hintText(): string {
    if (this.expandedView) {
      const total = this.fullBody(this.lastInnerWidth).length;
      const end = Math.min(total, this.bodyOffset + this.bodyViewportRows);
      return `↑↓ PgUp/PgDn 滚动 · Esc 返回预览 · 行 ${String(this.bodyOffset + 1)}-${String(end)}/${String(total)}`;
    }
    const letters = this.options
      .map((option) => option.hotkey)
      .filter((hotkey): hotkey is string => hotkey !== undefined)
      .join("/");
    const shortcuts = letters === "" ? "" : `${letters} 快捷 · `;
    return `↑↓ 选择 · Enter 确认 · ${shortcuts}1-9 直选 · v 展开 · Esc 拒绝`;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private hintRow(): string {
    return this.hintText();
  }

  private emit(result: unknown): void {
    if (this.decided) return;
    this.decided = true;
    this.onDecideCallback(result);
  }

  private collapse(): void {
    this.expandedView = false;
    this.bodyOffset = 0;
    this.requestRenderCallback();
  }

  private toggleExpanded(): void {
    this.expandedView = !this.expandedView;
    this.bodyOffset = 0;
    this.requestRenderCallback();
  }

  private handleScroll(data: string): void {
    const full = this.fullBody(this.lastInnerWidth);
    const maxOffset = Math.max(0, full.length - this.bodyViewportRows);
    let next = this.bodyOffset;
    if (matchesKey(data, "up")) next -= 1;
    else if (matchesKey(data, "down")) next += 1;
    else if (matchesKey(data, "pageUp")) next -= Math.max(1, this.bodyViewportRows);
    else if (matchesKey(data, "pageDown")) next += Math.max(1, this.bodyViewportRows);
    else return;
    this.bodyOffset = Math.max(0, Math.min(maxOffset, next));
    this.requestRenderCallback();
  }

  private visibleBody(budget: number, width: number): readonly string[] {
    const rows = this.expandedView ? this.fullBody(width) : this.previewBody(width);
    this.bodyViewportRows = Math.max(1, budget);
    const maxOffset = Math.max(0, rows.length - this.bodyViewportRows);
    if (!this.expandedView) {
      return rows.slice(0, budget);
    }
    this.bodyOffset = Math.min(Math.max(0, this.bodyOffset), maxOffset);
    return rows.slice(this.bodyOffset, this.bodyOffset + budget);
  }

  private visibleOptions(capacity: number): readonly ApprovalOption[] {
    if (this.options.length <= capacity) {
      this.visibleStart = 0;
      return this.options;
    }
    const start = Math.max(0, Math.min(this.selected - Math.floor(capacity / 2), this.options.length - capacity));
    this.visibleStart = start;
    return this.options.slice(start, start + capacity);
  }

  private content(text: string, inner: number): string {
    return `${this.theme.amber("│")} ${truncateToWidth(text, inner, "", true)} ${this.theme.amber("│")}`;
  }

  private topBorder(width: number, inner: number): string {
    const badge = this.pendingCount() > 1 ? ` · 待处理 ${String(this.pendingCount())}` : "";
    const qualifier = this.qualifier() === undefined ? "" : ` · ${this.qualifier() ?? ""}`;
    const label = `─ ${this.theme.amber(this.title())}${qualifier}${badge} `;
    const labelWidth = visibleWidth(label);
    if (labelWidth >= width - 2) {
      return this.theme.amber("╭") + truncateToWidth(label, width - 2, "…", true) + this.theme.amber("╮");
    }
    const dashes = Math.max(0, width - 2 - labelWidth);
    void inner;
    return this.theme.amber(`╭${label}${"─".repeat(dashes)}╮`);
  }

  private bottomBorder(width: number): string {
    return this.theme.amber(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
  }

  private pendingCount(): number {
    return this.pendingCountCallback();
  }
}

function defaultSelection(options: readonly ApprovalOption[]): number {
  const accept = options.findIndex((option) => option.id === "accept");
  return accept === -1 ? 0 : accept;
}