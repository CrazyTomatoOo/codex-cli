import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type AnsiTheme, type DiagramKind, type MermaidArt, diagramKind, render, toAnsi } from "lovely-mermaid";

import type { PaletteHex, Theme } from "./palette.js";

/**
 * Mermaid rendering seam.
 *
 * Wraps `lovely-mermaid`'s `render` / `toAnsi` and owns the two caches the spec asks for
 * (`docs/spec/README.md` §4.2, `timeline-layout.md` §7): the parse result keyed by source,
 * and the ANSI lines keyed by source · width · theme version.
 *
 * The theme mapping is built from the **live** palette tokens (`Theme.hex`), never from the
 * library's fixed colours, so a `/theme` switch recolours every diagram on the next render.
 */

export type MermaidKind = DiagramKind | null;

export interface MermaidParse {
  readonly source: string;
  /** The diagram type the header declares; `null` when the renderer does not draw it. */
  readonly kind: MermaidKind;
  readonly art: MermaidArt | null;
  /** Advisory: art is real but incomplete. Never a reason to withhold the drawing. */
  readonly warnings: readonly string[];
}

/** Hard cap on the inline diagram width (`timeline-layout.md` §3 Mermaid row). */
export const MERMAID_INLINE_MAX_COLUMNS = 120;
/** Inline visual-row budget; above it the card folds to its summary. */
export const MERMAID_INLINE_MAX_ROWS = 26;

/** Keeps the caches bounded when a session streams many diagrams. */
const CACHE_LIMIT = 64;

const KIND_LABELS: Record<DiagramKind, string> = {
  flowchart: "流程图",
  state: "状态图",
  sequence: "时序图",
  class: "类图",
  er: "ER 图",
  pie: "饼图",
  mindmap: "思维导图",
  timeline: "时间线",
  gitgraph: "Git 图",
};

/** Chinese label for a supported kind; the raw header word for an unsupported one. */
export function mermaidKindLabel(kind: MermaidKind, source: string): string {
  if (kind !== null) return KIND_LABELS[kind];
  const header = mermaidHeaderWord(source);
  return header === "" ? "mermaid" : header;
}

/** The first meaningful header word of a source (`gantt`, `journey`, …), lowercased. */
export function mermaidHeaderWord(source: string): string {
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("%%")) continue;
    return (trimmed.split(/\s+/)[0] ?? "").toLowerCase();
  }
  return "";
}

/** Inline budget for the available body width: `min(available, 120)` columns × 26 rows. */
export function mermaidInlineBudget(availableWidth: number): { readonly columns: number; readonly rows: number } {
  const available = Math.max(1, Math.floor(availableWidth));
  return { columns: Math.min(available, MERMAID_INLINE_MAX_COLUMNS), rows: MERMAID_INLINE_MAX_ROWS };
}

function sgrFg(hex: string): string {
  const body = hex.replace(/^#/, "");
  const full =
    body.length === 3
      ? body
          .split("")
          .map((char) => char + char)
          .join("")
      : body;
  const red = Number.parseInt(full.slice(0, 2), 16);
  const green = Number.parseInt(full.slice(2, 4), 16);
  const blue = Number.parseInt(full.slice(4, 6), 16);
  return `38;2;${String(red)};${String(green)};${String(blue)}`;
}

/**
 * Maps the diagram's semantic roles onto the active palette.
 *
 * - `border` → `border` (the same token the card frame uses, so the drawing sits inside it)
 * - `text`   → `text`
 * - `edge`   → `cyan` (connectors stay distinct from box lines)
 * - `edgeLabel` → `muted` (edge annotations are subordinate)
 * - `title`  → bold `accent`
 */
export function mermaidAnsiTheme(hex: PaletteHex): AnsiTheme {
  return {
    border: sgrFg(hex.border),
    text: sgrFg(hex.text),
    edge: sgrFg(hex.cyan),
    edgeLabel: sgrFg(hex.muted),
    title: `1;${sgrFg(hex.accent)}`,
  };
}

/** Convenience overload for a live `Theme`. */
export function mermaidThemeFor(theme: Theme): AnsiTheme {
  return mermaidAnsiTheme(theme.hex);
}

export class MermaidEngine {
  private readonly parses = new Map<string, MermaidParse>();
  private readonly fullLines = new Map<string, readonly string[]>();
  private readonly fittedLines = new Map<string, readonly string[]>();

  /** Parses `source` (cached). The parse is independent of width and theme. */
  parse(source: string): MermaidParse {
    const cached = this.parses.get(source);
    if (cached !== undefined) return cached;

    const art = render(source);
    const parsed: MermaidParse = {
      source,
      kind: diagramKind(source),
      art,
      warnings: art === null ? [] : [...art.warnings],
    };
    remember(this.parses, source, parsed);
    return parsed;
  }

  /**
   * The diagram's own lines at its natural width, ANSI-coloured with the active palette.
   * This is what the zoom overlay reads, so it is deliberately **not** clipped.
   */
  diagramLines(source: string, theme: Theme, themeVersion: number): readonly string[] {
    const cached = this.fullLines.get(cacheKey(source, themeVersion));
    if (cached !== undefined) return cached;

    const art = this.parse(source).art;
    const lines = art === null ? [] : toAnsi(art, mermaidThemeFor(theme));
    remember(this.fullLines, cacheKey(source, themeVersion), lines);
    return lines;
  }

  /**
   * Diagram lines clipped to `width` columns; every line satisfies `visibleWidth <= width`.
   * A clipped line is padded to `width` so callers can compose rows without re-measuring.
   */
  fitLines(source: string, width: number, theme: Theme, themeVersion: number): readonly string[] {
    const effectiveWidth = Math.max(1, Math.floor(width));
    const key = cacheKey(source, themeVersion, effectiveWidth);
    const cached = this.fittedLines.get(key);
    if (cached !== undefined) return cached;

    const lines = this.diagramLines(source, theme, themeVersion).map((line) => clipToWidth(line, effectiveWidth));
    remember(this.fittedLines, key, lines);
    return lines;
  }
}

/** Clips an ANSI line to `width` display columns and pads it back out to exactly `width`. */
export function clipToWidth(line: string, width: number): string {
  const effectiveWidth = Math.max(0, Math.floor(width));
  if (effectiveWidth === 0) return "";
  const current = visibleWidth(line);
  if (current > effectiveWidth) return truncateToWidth(line, effectiveWidth, "", true);
  return current === effectiveWidth ? line : line + " ".repeat(effectiveWidth - current);
}

function remember<V>(map: Map<string, V>, key: string, value: V): V {
  map.set(key, value);
  if (map.size > CACHE_LIMIT) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  return value;
}

function cacheKey(source: string, themeVersion: number, width?: number): string {
  return width === undefined
    ? `${String(themeVersion)}\u0000${source}`
    : `${String(themeVersion)}\u0000${String(width)}\u0000${source}`;
}