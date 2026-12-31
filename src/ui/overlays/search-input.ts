import { Input, matchesKey, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { BUILTIN_PALETTES, createTheme } from "../../render/palette.js";

/**
 * `/search-full` without a term opens this one-field keyword overlay
 * (`search-and-export.md` §1.2): type to narrow, `Enter` searches the current query,
 * `Esc` closes without touching the draft in the Editor.
 */
export interface SearchInputOverlayOptions {
  readonly onSubmit: (term: string) => void;
  readonly onCancel: () => void;
  readonly theme?: Theme;
  readonly title?: string;
  readonly placeholder?: string;
}

export class SearchInputOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly input: Input;
  private readonly theme: Theme;
  private readonly onSubmitCallback: (term: string) => void;
  private readonly onCancelCallback: () => void;
  private readonly title: string;

  constructor(options: SearchInputOverlayOptions) {
    this.theme = options.theme ?? createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
    this.onSubmitCallback = options.onSubmit;
    this.onCancelCallback = options.onCancel;
    this.title = options.title ?? "全文搜索";
    this.input = new Input({
      prompt: "",
      placeholder: options.placeholder ?? "输入关键词，扫描卡片原始数据（含折叠全文）",
      placeholderStyle: (text) => this.theme.muted(text),
    });
    this.input.focused = true;
  }

  get value(): string {
    return this.input.getValue();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onCancelCallback();
      return;
    }
    if (matchesKey(data, "enter")) {
      const term = this.input.getValue().trim();
      if (term !== "") this.onSubmitCallback(term);
      return;
    }
    this.input.handleInput(data);
  }

  invalidate(): void {
    this.input.invalidate();
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (safeWidth < 6) return [truncateToWidth(this.title, safeWidth, "", true)];

    const inner = safeWidth - 2;
    const contentWidth = Math.max(1, inner - 2);
    const top = this.borderLine(inner, `─ ${this.title} `);
    const bottom = this.borderLine(inner, `─ Enter 搜索 · Esc 关闭 `);
    const inputLine = truncateToWidth(this.input.render(contentWidth)[0] ?? "", contentWidth, "", true);
    const padding = " ".repeat(Math.max(0, contentWidth - visibleWidth(inputLine)));
    return [top, `${this.theme.border("│")} ${inputLine}${padding} ${this.theme.border("│")}`, bottom];
  }

  private borderLine(inner: number, label: string): string {
    const painted = this.theme.border(label);
    const remaining = Math.max(0, inner - visibleWidth(label));
    return `${this.theme.border("╭")}${painted}${this.theme.border(`${"─".repeat(remaining)}╮`)}`;
  }
}