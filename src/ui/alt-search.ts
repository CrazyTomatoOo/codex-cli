import { bold, underline } from "../render/styles.js";
import type { Style, Theme } from "../render/palette.js";
import type { TuiAltScreen, TuiAltScreenOptions } from "@earendil-works/pi-tui";

/**
 * Bridge to pi-tui's built-in transcript search (`search-and-export.md` §1.1).
 *
 * The library exposes the search only through its input listener: `ctrl+shift+f` calls a
 * **private** `toggleSearch()`, and the query lives on a private `activeSearch`. There is
 * therefore no public opener, which is exactly the fallback the spec anticipated ("若内建公开
 * API 仅 toggleSearch/updateSearchQuery"). All coupling to that private surface lives here, is
 * feature-detected, and degrades to "unsupported" instead of throwing:
 *
 * - `open(term)` toggles the search and types the term into the search `Input` through the
 *   component's own public `handleInput`, so the overlay's result counter updates with it;
 * - `close()` mirrors `searchClose`;
 * - every opening (keybinding or `/search`) runs `onOpen`, which is how the app shows the
 *   one-line dim scope hint — the key itself is consumed by the library before app listeners.
 */

/** The scope sentence shown when the built-in search opens and in the speed-reference panel. */
export const SEARCH_SCOPE_HINT = "搜索范围：当前已加载的展开行（查折叠全文用 /search-full）";

/** `ctrl+u` inside the search input clears it, as in the Editor. */
const CLEAR_INPUT = "\x15";

interface PrivateSearchState {
  component?: { handleInput?(data: string): void };
  overlay?: { isFocused?(): boolean };
}

interface PrivateSearchSurface {
  toggleSearch?: () => void;
  closeSearch?: () => void;
  activeSearch?: PrivateSearchState;
}

export interface BuiltInSearchBridge {
  readonly supported: boolean;
  /** Opens (or reuses) the search overlay and optionally pre-fills the query. */
  open(term?: string): boolean;
  close(): boolean;
  isOpen(): boolean;
}

export interface BuiltInSearchBridgeOptions {
  /** Called whenever the search overlay becomes visible (keybinding or command). */
  readonly onOpen?: () => void;
}

export function createBuiltInSearchBridge(
  tui: TuiAltScreen,
  options: BuiltInSearchBridgeOptions = {},
): BuiltInSearchBridge {
  const surface = tui as unknown as PrivateSearchSurface;
  const supported = typeof surface.toggleSearch === "function";
  if (!supported) {
    return { supported: false, open: () => false, close: () => false, isOpen: () => false };
  }

  // Wrap the private opener once so *every* open path (the library's own key handling included)
  // reports the hint. The wrapper stays on the instance; nothing global is patched.
  const original = surface.toggleSearch!.bind(tui);
  surface.toggleSearch = (): void => {
    original();
    if (surface.activeSearch !== undefined) options.onOpen?.();
  };

  const isOpen = (): boolean => surface.activeSearch !== undefined;

  return {
    supported: true,
    open(term) {
      if (!isOpen()) surface.toggleSearch!();
      if (!isOpen()) return false;
      if (term !== undefined && term !== "") {
        const component = surface.activeSearch?.component;
        // Clear first so `/search <term>` replaces a previous query instead of appending.
        component?.handleInput?.(CLEAR_INPUT);
        component?.handleInput?.(term);
      }
      return true;
    },
    close() {
      if (!isOpen() || typeof surface.closeSearch !== "function") return false;
      surface.closeSearch();
      return true;
    },
    isOpen,
  };
}

/**
 * Theme-mapped highlight callbacks for `TuiAltScreenOptions`.
 *
 * The theme getter is read on every call, so a `/theme` switch restyles the next frame without
 * re-creating the TUI: matches get the theme's cyan foreground plus an underline, the current
 * match gets the accent colour as a bold inverse-video block, and the navigation buttons use the
 * accent colour (bold on hover) against the muted resting colour.
 */
export interface SearchStyles {
  readonly searchMatchStyle: (text: string) => string;
  readonly searchCurrentMatchStyle: (text: string) => string;
  readonly searchNavigationButtonStyle: (text: string, hovered: boolean) => string;
}

export function createSearchStyles(theme: () => Theme): SearchStyles {
  return {
    searchMatchStyle: (text) => underline(theme().cyan(text)),
    searchCurrentMatchStyle: (text) => bold(background(theme().hex.accent, inverse(text))),
    searchNavigationButtonStyle: (text, hovered) => (hovered ? bold(theme().accent(text)) : theme().muted(text)),
  };
}

/** The three style callbacks as `TuiAltScreenOptions` fields. */
export function searchStyleOptions(theme: () => Theme): Pick<
  TuiAltScreenOptions,
  "searchMatchStyle" | "searchCurrentMatchStyle" | "searchNavigationButtonStyle"
> {
  return createSearchStyles(theme);
}

function inverse(text: string): string {
  return `\x1b[7m${text}\x1b[27m`;
}

/** Truecolor background from a `#rrggbb` token; unrecognised values degrade to no background. */
function background(hex: string, text: string): string {
  const rgb = parseHex(hex);
  return rgb === undefined ? text : `\x1b[48;2;${String(rgb.red)};${String(rgb.green)};${String(rgb.blue)}m${text}\x1b[49m`;
}

function parseHex(hex: string): { red: number; green: number; blue: number } | undefined {
  const body = hex.startsWith("#") ? hex.slice(1) : hex;
  const full = body.length === 3 ? body.split("").map((part) => part + part).join("") : body;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return undefined;
  return {
    red: Number.parseInt(full.slice(0, 2), 16),
    green: Number.parseInt(full.slice(2, 4), 16),
    blue: Number.parseInt(full.slice(4, 6), 16),
  };
}

/** Bare style helper re-exported so callers can style the hint line the same way. */
export const dimHint: Style = (text) => `\x1b[2m${text}\x1b[22m`;