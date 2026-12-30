import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { BUILTIN_PALETTES, createTheme } from "../../render/palette.js";

/**
 * Bottom status line of the `/search-full` result overlay (`search-and-export.md` §1.2/§1.3).
 *
 * It is the only permanent feedback while navigating hits: the current position `第 i/N 处`
 * with the card summary, the scoped keys, and — when older history exists — the explicit
 * `[向更早多拉 10 轮继续搜]` action. Nothing here searches or loads: the app owns that.
 */
export interface SearchResultState {
  readonly term: string;
  /** 0-based index of the current hit; `-1` when nothing is selected. */
  readonly index: number;
  readonly total: number;
  readonly label: string;
  readonly searchedTurns: number;
  /** At least one 10-turn expansion already ran for this term. */
  readonly expanded: boolean;
  readonly canLoadOlder: boolean;
  readonly atBeginning: boolean;
  readonly loadingOlder: boolean;
}

export interface SearchResultOverlayOptions {
  readonly state: SearchResultState;
  readonly onClose: () => void;
  /** `[向更早多拉 10 轮继续搜]` clicked (`codex.load-older-and-search`, `defaultKeys: []`). */
  readonly onLoadOlder?: () => void;
  readonly theme?: Theme;
}

export const EXPANSION_BUTTON = "[向更早多拉 10 轮继续搜]";

export class SearchResultOverlay implements Component {
  readonly capturesViewportInput = true;

  private state: SearchResultState;
  private readonly onCloseCallback: () => void;
  private readonly onLoadOlderCallback: (() => void) | undefined;
  private readonly theme: Theme;
  private actionStart = -1;
  private actionEnd = -1;

  constructor(options: SearchResultOverlayOptions) {
    this.state = options.state;
    this.onCloseCallback = options.onClose;
    this.onLoadOlderCallback = options.onLoadOlder;
    this.theme = options.theme ?? createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
  }

  get currentState(): SearchResultState {
    return this.state;
  }

  update(patch: Partial<SearchResultState>): void {
    this.state = { ...this.state, ...patch };
  }

  /** `Esc`/`q` fallback; the app consumes the scoped actions first. */
  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") this.onCloseCallback();
  }

  /** Clicking the expansion button fires `codex.load-older-and-search`. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (event.y !== 1 || this.actionStart < 0) return undefined;
    if (event.x < this.actionStart || event.x >= this.actionEnd) return undefined;
    this.onLoadOlderCallback?.();
    return { handled: true };
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const rows: string[] = [this.headline()];
    const action = this.actionLine();
    this.actionStart = action === null ? -1 : 0;
    this.actionEnd = action === null ? -1 : visibleWidth(EXPANSION_BUTTON);
    if (action !== null) rows.push(action);
    return rows.map((row) => truncateToWidth(row, safeWidth, "…", true));
  }

  private headline(): string {
    const { term, index, total, label, searchedTurns } = this.state;
    if (total === 0) {
      const where = this.state.atBeginning
        ? `已检索至会话开头（共 ${String(searchedTurns)} 轮），未找到匹配`
        : this.state.expanded
          ? `已向上检索至 ${String(searchedTurns)} 轮，仍未找到匹配`
          : `已搜索当前加载的 ${String(searchedTurns)} 轮，未找到匹配`;
      return `${this.theme.muted(`全文搜索 "${term}"：`)}${this.theme.amber(where)}`;
    }
    const position = `第 ${String(index + 1)}/${String(total)} 处`;
    return [
      this.theme.muted(`全文搜索 "${term}"：`),
      this.theme.accent(position),
      this.theme.muted(`（${label}）`),
      this.theme.muted(" · Enter 下一个 / Shift+Enter 上一个 / Esc 退出"),
    ].join("");
  }

  private actionLine(): string | null {
    if (this.state.loadingOlder) return this.theme.muted("↑ 正在加载更早的 10 轮…");
    if (!this.state.canLoadOlder) return null;
    return `${this.theme.accent(EXPANSION_BUTTON)} ${this.theme.muted("（向更早加载 10 轮后优先搜新页）")}`;
  }
}