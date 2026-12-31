import type { MarkdownTheme } from "@earendil-works/pi-tui";

import { type Palette, defaultPalette, bold, dim, italic, strikethrough, underline } from "./styles.js";

/**
 * `MarkdownTheme` for assistant output.
 *
 * The `highlightCode` hook (highlight.js → ANSI) belongs to the diff/highlighting ticket;
 * until then code blocks render as plain bordered blocks without per-token color.
 */
export function createMarkdownTheme(palette: Palette = defaultPalette): MarkdownTheme {
  return {
    heading: palette.heading,
    link: (text) => underline(palette.accent(text)),
    linkUrl: palette.muted,
    code: (text) => palette.accentSoft(text),
    codeBlock: palette.text,
    codeBlockBorder: (text) => dim(text),
    quote: (text) => italic(palette.muted(text)),
    quoteBorder: palette.border,
    hr: palette.border,
    listBullet: palette.accent,
    bold,
    italic,
    strikethrough,
    underline,
  };
}