import type { MarkdownTheme } from "@earendil-works/pi-tui";

import { type Palette, bold } from "./styles.js";

/**
 * The semantic color tokens of the TUI.
 *
 * User-facing overrides (`tui.toml` `[themes.<name>]`) may only touch
 * `USER_OVERRIDABLE_TOKENS`; the syntax-highlighting and surface tokens are derived from
 * them so a custom theme stays coherent (spec `timeline-layout.md` §8).
 */
export const USER_OVERRIDABLE_TOKENS = [
  "text",
  "dimText",
  "muted",
  "accent",
  "accentSoft",
  "green",
  "red",
  "amber",
  "purple",
  "cyan",
  "border",
  "codeBg",
  "diffAddBg",
  "diffDelBg",
] as const;

export type UserOverridableToken = (typeof USER_OVERRIDABLE_TOKENS)[number];

export interface PaletteHex {
  readonly text: string;
  readonly dimText: string;
  readonly muted: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly green: string;
  readonly red: string;
  readonly amber: string;
  readonly purple: string;
  readonly cyan: string;
  readonly border: string;
  readonly codeBg: string;
  readonly diffAddBg: string;
  readonly diffDelBg: string;
  // Derived / internal surface tokens.
  readonly railBody: string;
  readonly userBar: string;
  readonly reasoningText: string;
  readonly cardBg: string;
  readonly barBg: string;
  readonly diffAddGutter: string;
  readonly diffDelGutter: string;
  readonly gutterNum: string;
  // highlight.js token colors.
  readonly kw: string;
  readonly str: string;
  readonly num: string;
  readonly fn: string;
  readonly cm: string;
  readonly attr: string;
  readonly type: string;
}

export type BuiltinThemeName = "tokyo" | "graphite" | "ocean";

export const BUILTIN_PALETTES: Record<BuiltinThemeName, PaletteHex> = {
  tokyo: {
    text: "#d5d9eb",
    dimText: "#9aa2c5",
    muted: "#677190",
    accent: "#7aa2f7",
    accentSoft: "#3d59a1",
    green: "#9ece6a",
    red: "#f7768e",
    amber: "#e0af68",
    purple: "#bb9af7",
    cyan: "#2ac3de",
    border: "#2f354a",
    codeBg: "#1c2230",
    diffAddBg: "#1e2d2a",
    diffDelBg: "#322330",
    railBody: "#2f354a",
    userBar: "#7aa2f7",
    reasoningText: "#8f97b8",
    cardBg: "#1b202d",
    barBg: "#141822",
    diffAddGutter: "#2a4a3a",
    diffDelGutter: "#4a2a3a",
    gutterNum: "#596280",
    kw: "#bb9af7",
    str: "#9ece6a",
    num: "#ff9e64",
    fn: "#7aa2f7",
    cm: "#586585",
    attr: "#73daca",
    type: "#2ac3de",
  },
  graphite: {
    text: "#ddd8ce",
    dimText: "#aba496",
    muted: "#787266",
    accent: "#d97757",
    accentSoft: "#8a4d36",
    green: "#8fb573",
    red: "#e06c75",
    amber: "#d6a85a",
    purple: "#b493c7",
    cyan: "#7ab8b2",
    border: "#38352f",
    codeBg: "#22201d",
    diffAddBg: "#263024",
    diffDelBg: "#332324",
    railBody: "#3b3832",
    userBar: "#d97757",
    reasoningText: "#a39c8f",
    cardBg: "#22201d",
    barBg: "#1b1a17",
    diffAddGutter: "#334631",
    diffDelGutter: "#4b2d2f",
    gutterNum: "#6f695f",
    kw: "#d97757",
    str: "#a8be81",
    num: "#d6a85a",
    fn: "#86b8b1",
    cm: "#6f695f",
    attr: "#b493c7",
    type: "#7ab8b2",
  },
  ocean: {
    text: "#e4f1f8",
    dimText: "#9cb8cc",
    muted: "#5f7d94",
    accent: "#38bdf8",
    accentSoft: "#0ea5e9",
    green: "#4ade80",
    red: "#fb7185",
    amber: "#fbbf24",
    purple: "#c084fc",
    cyan: "#22d3ee",
    border: "#1e3a4f",
    codeBg: "#0c1e2e",
    diffAddBg: "#10352c",
    diffDelBg: "#3b1a29",
    railBody: "#1e3a4f",
    userBar: "#38bdf8",
    reasoningText: "#8fb3c9",
    cardBg: "#0f2537",
    barBg: "#081a28",
    diffAddGutter: "#175344",
    diffDelGutter: "#572338",
    gutterNum: "#4c728c",
    kw: "#c084fc",
    str: "#4ade80",
    num: "#fbbf24",
    fn: "#38bdf8",
    cm: "#5f7d94",
    attr: "#22d3ee",
    type: "#67e8f9",
  },
};

export const BUILTIN_THEME_NAMES = Object.keys(BUILTIN_PALETTES) as BuiltinThemeName[];

/** Prototype-compatible alias. */
export const PALETTES = BUILTIN_PALETTES;
export type ThemePalette = PaletteHex;

export type Style = (text: string) => string;
export type BackgroundStyle = (text: string) => string;

/**
 * A full theme: the semantic styling callbacks every component consumes, plus the hex map
 * they resolve to. `Theme` structurally satisfies the older `Palette` interface, so cards
 * written against `Palette` keep working unchanged.
 */
export interface Theme extends Palette {
  readonly name: string;
  readonly hex: PaletteHex;
  readonly dimText: Style;
  readonly muted: Style;
  readonly accent: Style;
  readonly accentSoft: Style;
  readonly green: Style;
  readonly red: Style;
  readonly amber: Style;
  readonly purple: Style;
  readonly cyan: Style;
  readonly border: Style;
  readonly userBar: Style;
  readonly reasoningText: Style;
  readonly railBody: Style;
  readonly gutterNum: Style;
  readonly codeBg: BackgroundStyle;
  readonly diffAddBg: BackgroundStyle;
  readonly diffDelBg: BackgroundStyle;
  readonly diffAddGutter: BackgroundStyle;
  readonly diffDelGutter: BackgroundStyle;
  readonly code: {
    readonly kw: Style;
    readonly str: Style;
    readonly num: Style;
    readonly fn: Style;
    readonly cm: Style;
    readonly attr: Style;
    readonly type: Style;
  };
}

export interface ResolvedTheme {
  readonly name: string;
  readonly hex: PaletteHex;
  readonly warning?: string;
}

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
}

function rgbOf(hex: string): { red: number; green: number; blue: number } {
  const body = hex.slice(1);
  const full =
    body.length === 3
      ? body
          .split("")
          .map((char) => char + char)
          .join("")
      : body;
  return {
    red: Number.parseInt(full.slice(0, 2), 16),
    green: Number.parseInt(full.slice(2, 4), 16),
    blue: Number.parseInt(full.slice(4, 6), 16),
  };
}

/** Truecolor foreground, resetting only the foreground so nesting inside bold/dim is safe. */
export function fgHex(hex: string): Style {
  const { red, green, blue } = rgbOf(hex);
  return (text: string) => `\x1b[38;2;${String(red)};${String(green)};${String(blue)}m${text}\x1b[39m`;
}

/** Truecolor background, resetting only the background. */
export function bgHex(hex: string): BackgroundStyle {
  const { red, green, blue } = rgbOf(hex);
  return (text: string) => `\x1b[48;2;${String(red)};${String(green)};${String(blue)}m${text}\x1b[49m`;
}

/**
 * Builds a theme. `readHex` is invoked on every styled string, which is what lets the
 * `ThemeManager` swap palettes without rebuilding every `Markdown`/card theme callback.
 */
export function createTheme(
  hex: PaletteHex | (() => PaletteHex),
  name: string | (() => string),
): Theme {
  const readHex = typeof hex === "function" ? hex : (): PaletteHex => hex;
  const readName = typeof name === "function" ? name : (): string => name;

  const token = (pick: (value: PaletteHex) => string): Style => (text) => fgHex(pick(readHex()))(text);
  const bgToken = (pick: (value: PaletteHex) => string): BackgroundStyle => (text) => bgHex(pick(readHex()))(text);

  const green = token((value) => value.green);
  const red = token((value) => value.red);
  const amber = token((value) => value.amber);
  const accent = token((value) => value.accent);
  const heading: Style = (text) => bold(accent(text));

  const result: Theme = {
    get name() {
      return readName();
    },
    get hex() {
      return readHex();
    },
    text: token((value) => value.text),
    dimText: token((value) => value.dimText),
    muted: token((value) => value.muted),
    accent,
    accentSoft: token((value) => value.accentSoft),
    green,
    red,
    amber,
    purple: token((value) => value.purple),
    cyan: token((value) => value.cyan),
    border: token((value) => value.border),
    userBar: token((value) => value.userBar),
    reasoningText: token((value) => value.reasoningText),
    railBody: token((value) => value.railBody),
    gutterNum: token((value) => value.gutterNum),
    codeBg: bgToken((value) => value.codeBg),
    diffAddBg: bgToken((value) => value.diffAddBg),
    diffDelBg: bgToken((value) => value.diffDelBg),
    diffAddGutter: bgToken((value) => value.diffAddGutter),
    diffDelGutter: bgToken((value) => value.diffDelGutter),
    code: {
      kw: token((value) => value.kw),
      str: token((value) => value.str),
      num: token((value) => value.num),
      fn: token((value) => value.fn),
      cm: token((value) => value.cm),
      attr: token((value) => value.attr),
      type: token((value) => value.type),
    },
    // `Palette` compatibility aliases.
    ok: green,
    warn: amber,
    error: red,
    heading,
  };

  return result;
}

function withOverrides(base: PaletteHex, overrides: Readonly<Record<string, string>>): PaletteHex {
  const merged: PaletteHex = { ...base };

  for (const key of USER_OVERRIDABLE_TOKENS) {
    const value = overrides[key];
    if (value !== undefined) (merged as unknown as Record<string, string>)[key] = value;
  }

  // The fixed token set is user-facing; the rest is derived so a custom theme does not
  // mix, say, an ocean accent with tokyo's keyword purple.
  return {
    ...merged,
    railBody: merged.border,
    userBar: merged.accent,
    reasoningText: merged.dimText,
    gutterNum: merged.muted,
    kw: merged.purple,
    str: merged.green,
    num: merged.amber,
    fn: merged.accent,
    cm: merged.muted,
    attr: merged.cyan,
    type: merged.cyan,
  };
}

/**
 * Resolves `appearance.theme` against the built-ins and the `[themes.*]` overrides.
 * An unknown name or an invalid override hex falls back to `tokyo` and returns the one
 * non-fatal warning the startup path surfaces.
 */
export function resolveTheme(
  themeName: string,
  themes: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ResolvedTheme {
  const overrides = themes[themeName];

  if (!(themeName in BUILTIN_PALETTES) && overrides === undefined) {
    return {
      name: "tokyo",
      hex: BUILTIN_PALETTES.tokyo,
      warning: `未知主题 "${themeName}"，已回退 "tokyo"`,
    };
  }

  const base = themeName in BUILTIN_PALETTES ? BUILTIN_PALETTES[themeName as BuiltinThemeName] : BUILTIN_PALETTES.tokyo;
  if (overrides === undefined) return { name: themeName, hex: base };

  for (const [key, value] of Object.entries(overrides)) {
    if (!(USER_OVERRIDABLE_TOKENS as readonly string[]).includes(key)) continue;
    if (!isHexColor(value)) {
      return {
        name: "tokyo",
        hex: BUILTIN_PALETTES.tokyo,
        warning: `主题 "${themeName}" 的颜色 "${String(value)}" 非法（需 #RGB/#RRGGBB），已回退 "tokyo"`,
      };
    }
  }

  return { name: themeName, hex: withOverrides(base, overrides) };
}

/** The Markdown theme whose callbacks track the active palette (see `createTheme`). */
export function createMarkdownThemeFrom(theme: Theme, options: ThemeMarkdownOptions = {}): MarkdownTheme {
  return {
    heading: theme.heading,
    link: (text) => `\x1b[4m${theme.accent(text)}\x1b[24m`,
    linkUrl: theme.muted,
    code: theme.accentSoft,
    codeBlock: theme.text,
    codeBlockBorder: theme.muted,
    quote: (text) => `\x1b[3m${theme.muted(text)}\x1b[23m`,
    quoteBorder: theme.border,
    hr: theme.border,
    listBullet: theme.accent,
    bold,
    italic: (text) => `\x1b[3m${text}\x1b[23m`,
    strikethrough: (text) => `\x1b[9m${text}\x1b[29m`,
    underline: (text) => `\x1b[4m${text}\x1b[24m`,
    ...(options.highlightCode === undefined ? {} : { highlightCode: options.highlightCode }),
  };
}

export interface ThemeMarkdownOptions {
  readonly highlightCode?: (code: string, lang?: string) => string[];
}