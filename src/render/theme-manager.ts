import type { MarkdownTheme } from "@earendil-works/pi-tui";

import {
  BUILTIN_PALETTES,
  createMarkdownThemeFrom,
  createTheme,
  resolveTheme,
  type PaletteHex,
  type Theme,
  type ThemeMarkdownOptions,
} from "./palette.js";

export interface ThemeManagerOptions {
  /** `appearance.theme` from `tui.toml`. */
  readonly theme: string;
  /** `[themes.<name>]` overrides from `tui.toml`. */
  readonly themes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ThemeChangeResult {
  /** The theme actually applied (may be `tokyo` after a fallback). */
  readonly name: string;
  readonly fallback: boolean;
  readonly warning?: string;
}

interface ThemeSnapshot {
  readonly name: string;
  readonly hex: PaletteHex;
}

/**
 * Owns the active palette and the "preview while the picker cursor moves" lifecycle.
 *
 * The exposed `theme` and Markdown callbacks are **stable objects whose functions read the
 * current hex map**, so a theme switch updates every component that holds a reference; the
 * render caches are invalidated via `version`.
 */
export class ThemeManager {
  readonly warnings: readonly string[];

  private active: ThemeSnapshot;
  private previewBase: ThemeSnapshot | undefined;
  private currentVersion = 0;
  private readonly themes: Readonly<Record<string, Readonly<Record<string, string>>>>;
  private readonly themeObject: Theme;

  constructor(options: ThemeManagerOptions) {
    this.themes = options.themes ?? {};
    const resolved = resolveTheme(options.theme, this.themes);
    this.active = { name: resolved.name, hex: resolved.hex };
    this.warnings = resolved.warning === undefined ? [] : [resolved.warning];

    this.themeObject = createTheme(
      () => this.active.hex,
      () => this.active.name,
    );
  }

  get name(): string {
    return this.active.name;
  }

  get hex(): PaletteHex {
    return this.active.hex;
  }

  get theme(): Theme {
    return this.themeObject;
  }

  /** Monotonic counter used as part of every card's render-cache key. */
  get version(): number {
    return this.currentVersion;
  }

  get isPreviewing(): boolean {
    return this.previewBase !== undefined;
  }

  /** Builds a Markdown theme bound to the live palette; `highlightCode` is optional. */
  markdownTheme(options: ThemeMarkdownOptions = {}): MarkdownTheme {
    return createMarkdownThemeFrom(this.themeObject, options);
  }

  /** Alias for callers that prefer a getter. */
  getTheme(): Theme {
    return this.themeObject;
  }

  /** Applies a theme and persists the choice at the caller's discretion. */
  setTheme(name: string): ThemeChangeResult {
    this.previewBase = undefined;
    return this.apply(name);
  }

  /** Alias for `previewTheme` (picker cursor moves). */
  preview(name: string): ThemeChangeResult {
    return this.previewTheme(name);
  }

  /** Applies a theme temporarily; the first call remembers what to restore on cancel. */
  previewTheme(name: string): ThemeChangeResult {
    if (this.previewBase === undefined) this.previewBase = { ...this.active };
    return this.apply(name);
  }

  /** Esc: restore the theme that was active before the picker opened. */
  cancelPreview(): void {
    if (this.previewBase === undefined) return;
    this.active = this.previewBase;
    this.previewBase = undefined;
    this.currentVersion += 1;
  }

  /** Enter: keep the previewed theme and return its name. */
  commitPreview(): string {
    this.previewBase = undefined;
    return this.active.name;
  }

  private apply(name: string): ThemeChangeResult {
    const resolved = resolveTheme(name, this.themes);
    this.active = { name: resolved.name, hex: resolved.hex };
    this.currentVersion += 1;
    return {
      name: resolved.name,
      fallback: resolved.warning !== undefined,
      ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
    };
  }
}

export { BUILTIN_PALETTES };