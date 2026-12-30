/**
 * ANSI styling primitives and the default palette.
 *
 * Ticket #19 replaces this with a full theme manager (tokyo/graphite/ocean + custom themes
 * from `tui.toml`); until then these are the semantic colors the first slice needs, and
 * every style is a plain `(text) => string` so pi-tui components can consume them directly.
 */

export const OSC133_PROMPT_START = "\x1b]133;A\x07";

/** `(text) => text`, i.e. no styling. */
export const plain = (text: string): string => text;

export const bold = (text: string): string => `\x1b[1m${text}\x1b[22m`;
export const dim = (text: string): string => `\x1b[2m${text}\x1b[22m`;
export const italic = (text: string): string => `\x1b[3m${text}\x1b[23m`;
export const underline = (text: string): string => `\x1b[4m${text}\x1b[24m`;
export const strikethrough = (text: string): string => `\x1b[9m${text}\x1b[29m`;

/** Truecolor foreground. Uses the `39` reset so nesting inside bold/dim is safe. */
export const fg =
  (red: number, green: number, blue: number) =>
  (text: string): string =>
    `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;

export interface Palette {
  readonly accent: (text: string) => string;
  readonly accentSoft: (text: string) => string;
  readonly border: (text: string) => string;
  readonly muted: (text: string) => string;
  readonly text: (text: string) => string;
  readonly ok: (text: string) => string;
  readonly warn: (text: string) => string;
  readonly error: (text: string) => string;
  readonly heading: (text: string) => string;
}

/** Default "tokyo"-flavored palette; the three named themes land in ticket #19. */
export const defaultPalette: Palette = {
  accent: fg(0x7a, 0xa2, 0xf7),
  accentSoft: fg(0x3d, 0x59, 0xa1),
  border: fg(0x3b, 0x42, 0x61),
  muted: fg(0x56, 0x5f, 0x89),
  text: fg(0xc0, 0xca, 0xf5),
  ok: fg(0x9e, 0xce, 0x6a),
  warn: fg(0xe0, 0xaf, 0x68),
  error: fg(0xf7, 0x76, 0x8e),
  heading: (text: string) => bold(fg(0x7a, 0xa2, 0xf7)(text)),
};