import { OSC133_PROMPT_START } from "../render/styles.js";

/**
 * Prompt jumping over already-rendered transcript rows (OSC 133).
 *
 * pi-tui implements `tui.altScreen.previousPrompt`/`nextPrompt` privately against the primary
 * scroll view's `scrollContentLines`. The same logic lives here so the app can also expose the
 * keyboard-conflict fallback commands `/prompt-prev` and `/prompt-next` **without touching
 * private fields**: the caller passes `timeline.render(width)` (the scroll view's child lines,
 * which is exactly what `scrollContentLines` holds) and the current `scrollTop`.
 *
 * Contract (`search-and-export.md` §2): a prompt marker is `\x1b]133;A` followed by BEL or ST at
 * byte 0 of a rendered row; the jump starts one row away from the current top, so the top row
 * is never re-selected.
 */

const PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/u;

/** Row indices whose first bytes are a prompt-start marker, ascending. */
export function promptRows(lines: readonly string[]): number[] {
  const rows: number[] = [];
  for (let row = 0; row < lines.length; row++) {
    if (PROMPT_START.test(lines[row] ?? "")) rows.push(row);
  }
  return rows;
}

/**
 * The row to jump to from `from` in `direction` (`-1` previous, `1` next), or `undefined` when
 * there is no prompt further in that direction.
 */
export function findPromptJumpTarget(
  lines: readonly string[],
  from: number,
  direction: -1 | 1,
): number | undefined {
  const rows = promptRows(lines);
  if (direction < 0) {
    let target: number | undefined;
    for (const row of rows) {
      if (row < from) target = row;
      else break;
    }
    return target;
  }
  return rows.find((row) => row > from);
}

/**
 * Help-panel copy for the prompt-jump keys (`keybindings-and-commands.md` §4.1): the primary
 * chord avoids macOS Mission Control, which swallows `Ctrl+↑`/`Ctrl+↓` by default. Ticket #27
 * renders the panel; this string is the shared source for that row.
 */
export const PROMPT_JUMP_HELP =
  "Ctrl+Shift+↑ / Ctrl+Shift+↓ 跳到上一条 / 下一条你的消息（macOS Mission Control 常截获 Ctrl+↑/↓，故主标 Shift 组合）";

/** Convenience for a freshly rendered transcript: `OSC133_PROMPT_START` is the only marker. */
export function isPromptStart(line: string): boolean {
  return line.startsWith(OSC133_PROMPT_START);
}