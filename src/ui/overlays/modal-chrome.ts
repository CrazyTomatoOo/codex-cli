import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { Theme } from "../../render/palette.js";

/**
 * Self-drawn modal chrome shared by the non-approval dialogs (ticket #21).
 *
 * pi-tui overlays have no border option, so every modal draws its own rounded amber frame
 * exactly like the approval dialogs (`approval-dialog.ts`, `timeline-layout.md` §6). These
 * helpers keep the two new dialog families visually identical to the approvals without
 * touching #20's implementation.
 */

/** `╭─ title ─────╮`, truncated when the title itself would overflow. */
export function topBorder(theme: Theme, width: number, title: string): string {
  const label = `─ ${theme.amber(title)} `;
  const labelWidth = visibleWidth(label);
  if (labelWidth >= width - 2) {
    return theme.amber("╭") + truncateToWidth(label, width - 2, "…", true) + theme.amber("╮");
  }
  return theme.amber(`╭${label}${"─".repeat(Math.max(0, width - 2 - labelWidth))}╮`);
}

export function bottomBorder(theme: Theme, width: number): string {
  return theme.amber(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
}

/** One framed content row: `│ … │`, clipped to the inner width. */
export function contentRow(theme: Theme, text: string, inner: number): string {
  return `${theme.amber("│")} ${truncateToWidth(text, inner, "", true)} ${theme.amber("│")}`;
}