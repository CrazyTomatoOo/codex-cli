import { matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";
import { bottomBorder, contentRow, topBorder } from "./modal-chrome.js";

/**
 * `/logs` — a read-only information overlay (`keybindings-and-commands.md` §5).
 *
 * Shows the absolute stderr log path and its last 20 lines. `c` copies the path, `o` opens
 * the file with the OS viewer, `Esc`/`q` close. It is deliberately not a pager: the file is
 * written by the backend, and the overlay must never block on IO.
 */

export const LOGS_TAIL_LINES = 20;

export interface LogsOverlayOptions {
  readonly path: string;
  readonly lines: readonly string[];
  readonly theme: Theme;
  readonly copyPath: (path: string) => void;
  readonly openPath: (path: string) => void;
  readonly onClose: () => void;
}

export class LogsOverlay implements Component {
  readonly capturesViewportInput = true;

  private readonly options: LogsOverlayOptions;

  constructor(options: LogsOverlayOptions) {
    this.options = options;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.options.onClose();
      return;
    }
    if (data === "c") {
      this.options.copyPath(this.options.path);
      return;
    }
    if (data === "o") {
      this.options.openPath(this.options.path);
    }
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const theme = this.options.theme;
    const full = Math.max(1, Math.floor(width));
    if (full < 12) return [truncateToWidth(`${this.options.path}`, full, "…", true)];
    const inner = full - 4;

    const rows: string[] = [];
    rows.push(topBorder(theme, full, "日志"));
    rows.push(contentRow(theme, theme.accent(this.options.path), inner));
    rows.push(contentRow(theme, theme.muted("末尾 20 行："), inner));
    if (this.options.lines.length === 0) {
      rows.push(contentRow(theme, theme.muted("（日志为空）"), inner));
    } else {
      for (const line of this.options.lines.slice(-LOGS_TAIL_LINES)) {
        rows.push(contentRow(theme, theme.dimText(line), inner));
      }
    }
    rows.push(contentRow(theme, theme.muted("c 复制路径 · o 外部打开 · Esc/q 关闭"), inner));
    rows.push(bottomBorder(theme, full));
    return rows;
  }
}