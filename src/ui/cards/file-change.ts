import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { createHighlightCode } from "../../render/highlight.js";
import type { Theme } from "../../render/palette.js";
import { densitySpec, type DensityPreset } from "../density.js";
import { isExpanded, type PinState } from "../pins.js";
import { BaseCard, type BaseCardOptions, type FullViewDocument } from "./base-card.js";
import {
  formatPatchText,
  normalizeFileChange,
  parseUnifiedDiff,
  sectionTotals,
  type DiffRow,
  type FileChangeInput,
  type FileSection,
  type FileSectionStatus,
  type InlineSegment,
} from "../../render/diff-engine.js";
import { attachInlineSegments, wordDiff, type WordDiffFn } from "../../render/word-diff.js";

export type FileChangeStatus = "inProgress" | "completed" | "failed" | "declined";

/** Highlight hook seam: default is highlight.js through the live theme; tests inject a counter. */
export type LineHighlightFn = (code: string, language: string | undefined) => readonly string[];

export interface FileChangeCardOptions extends Omit<BaseCardOptions, "autoOpen"> {
  readonly changes: readonly FileChangeInput[];
  readonly status?: FileChangeStatus;
  readonly highlight?: LineHighlightFn;
  readonly wordDiffer?: WordDiffFn;
}

/** Two 4-column line numbers, a marker and a space: 4 + 1 + 4 + 1 + 1 + 1. */
export const DIFF_PREFIX_WIDTH = 12;

/** Inline "pinned open" cap; beyond this the full-view reader is the right place. */
export const EXPANDED_ROW_CAP = 1_000;

const HUNK_FOLD_LIMIT = 5;
const VERBOSE_EDGE_ROWS = 8;

// ── language inference ───────────────────────────────────────────────────────

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  md: "markdown",
  markdown: "markdown",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  lua: "lua",
  diff: "diff",
  patch: "diff",
};

export function detectLanguage(path: string): string | undefined {
  const base = path.split(/[\\/]/).at(-1) ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return LANGUAGE_BY_EXTENSION[base.slice(dot + 1).toLowerCase()];
}

// ── styling helpers ──────────────────────────────────────────────────────────

function statusLetter(theme: Theme, status: FileSectionStatus): string {
  switch (status) {
    case "A":
      return theme.green("A");
    case "D":
      return theme.red("D");
    case "R":
      return theme.purple("R");
    default:
      return theme.accent("M");
  }
}

function countsText(theme: Theme, section: FileSection): string {
  switch (section.status) {
    case "A":
      return theme.green(`+${String(section.added)}`);
    case "D":
      return theme.red(`−${String(section.deleted)}`);
    default:
      return `${theme.green(`+${String(section.added)}`)} ${theme.red(`−${String(section.deleted)}`)}`;
  }
}

export function fileSectionHeader(section: FileSection, theme: Theme, expanded: boolean): string {
  const label = section.label === null ? "" : theme.muted(`  ${section.label}`);
  const arrow = theme.muted(expanded ? " ▾" : " ▸");
  return `${statusLetter(theme, section.status)} ${theme.text(section.displayPath)} ${countsText(theme, section)}${label}${arrow}`;
}

function applyUnderlineRanges(styled: string, ranges: readonly (readonly [number, number])[]): string {
  if (ranges.length === 0) return styled;
  let out = "";
  let visible = 0;
  let rangeIndex = 0;
  let open = false;

  for (let index = 0; index < styled.length; index++) {
    const char = styled[index] ?? "";
    if (char === "\x1b") {
      // Copy the whole CSI sequence untouched so syntax colours survive.
      let end = index + 1;
      if (styled[end] === "[") {
        end += 1;
        while (end < styled.length && !/[@-~]/.test(styled[end] ?? "")) end += 1;
        end += 1;
      }
      out += styled.slice(index, end);
      index = end - 1;
      continue;
    }

    while (rangeIndex < ranges.length && (ranges[rangeIndex]?.[1] ?? 0) <= visible) {
      if (open) {
        out += "\x1b[24m";
        open = false;
      }
      rangeIndex += 1;
    }
    if (!open && rangeIndex < ranges.length && (ranges[rangeIndex]?.[0] ?? 0) <= visible) {
      out += "\x1b[4m";
      open = true;
    }
    out += char;
    visible += 1;
  }
  if (open) out += "\x1b[24m";
  return out;
}

function changedRanges(segments: readonly InlineSegment[]): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  let offset = 0;
  for (const segment of segments) {
    const length = segment.text.length;
    if (segment.changed && length > 0) ranges.push([offset, offset + length]);
    offset += length;
  }
  return ranges;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[@-~]/g, "");
}

interface StyledCacheEntry {
  readonly themeVersion: number;
  readonly ansi: string;
}

/** One highlighted/underlined ANSI line per row, cached on theme version only. */
class DiffRowRenderer {
  private readonly cache = new WeakMap<DiffRow, StyledCacheEntry>();

  constructor(
    private readonly theme: Theme,
    private readonly highlight: LineHighlightFn,
    private readonly themeVersion: () => number,
  ) {}

  styledCode(row: DiffRow, language: string | undefined): string {
    const version = this.themeVersion();
    const cached = this.cache.get(row);
    if (cached !== undefined && cached.themeVersion === version) return cached.ansi;

    const plain = this.paintPlain(row);
    let ansi = plain;
    if (language !== undefined && row.text !== "") {
      try {
        const lines = this.highlight(row.text, language);
        if (lines.length === 1 && lines[0] !== undefined && stripAnsi(lines[0]) === row.text) {
          ansi = lines[0];
        }
      } catch {
        ansi = plain;
      }
    }
    if (row.segs !== undefined) {
      const underlined = applyUnderlineRanges(ansi, changedRanges(row.segs));
      if (stripAnsi(underlined) === row.text) ansi = underlined;
    }
    this.cache.set(row, { themeVersion: version, ansi });
    return ansi;
  }

  private paintPlain(row: DiffRow): string {
    if (row.kind === "add") return this.theme.green(row.text);
    if (row.kind === "del") return this.theme.red(row.text);
    return this.theme.text(row.text);
  }

  gutter(row: DiffRow): string {
    const theme = this.theme;
    const oldNo = row.oldLine === null ? "    " : String(row.oldLine).padStart(4).slice(-4);
    const newNo = row.newLine === null ? "    " : String(row.newLine).padStart(4).slice(-4);
    if (row.kind === "add") return `${theme.green(oldNo)} ${theme.green(newNo)} ${theme.green("+")} `;
    if (row.kind === "del") return `${theme.red(oldNo)} ${theme.red(newNo)} ${theme.red("-")} `;
    return `${theme.gutterNum(oldNo)} ${theme.gutterNum(newNo)} ${theme.muted(" ")} `;
  }

  /** Renders one logical row into width-safe visual rows with hanging indent. */
  render(row: DiffRow, language: string | undefined, width: number): string[] {
    if (row.kind === "hunk") return [this.theme.purple(row.text)];

    const prefix = this.gutter(row);
    const code = this.styledCode(row, language);
    const codeWidth = Math.max(1, Math.floor(width) - DIFF_PREFIX_WIDTH);
    const wrapped = code === "" ? [""] : wrapTextWithAnsi(code, codeWidth);
    return wrapped.map((chunk, index) => (index === 0 ? `${prefix}${chunk}` : `${" ".repeat(DIFF_PREFIX_WIDTH)}${chunk}`));
  }

  /** Width-unbounded form for the full-view reader (the overlay wraps/pans). */
  renderFull(row: DiffRow, language: string | undefined): string {
    if (row.kind === "hunk") return this.theme.purple(row.text);
    return `${this.gutter(row)}${this.styledCode(row, language)}`;
  }
}

// ── density folding ──────────────────────────────────────────────────────────

type BodyItem = DiffRow | string;

function contentRowCount(rows: readonly DiffRow[]): number {
  return rows.reduce((count, row) => (row.kind === "hunk" ? count : count + 1), 0);
}

/**
 * First N **content** rows of one section, keeping the hunk headers that introduce them.
 * Used by the approval preview (`rowsPerFile: 8`), which must show real rows even when the
 * file's diff exceeds the density fold budget.
 */
function leadingRows(section: FileSection, limit: number, theme: Theme): readonly BodyItem[] {
  const rows = section.rows;
  if (rows.length <= limit) return rows;
  const kept: BodyItem[] = [];
  let content = 0;
  for (const row of rows) {
    if (content >= limit) break;
    kept.push(row);
    if (row.kind !== "hunk") content += 1;
  }
  const remaining = contentRowCount(rows) - content;
  if (remaining > 0) kept.push(note(theme, `… 其余 ${String(remaining)} 行（按 v 展开）`));
  return kept;
}

function note(theme: Theme, text: string): string {
  return theme.muted(text);
}

/**
 * Applies the spec's three single-file budgets (`timeline-layout.md` §3):
 * compact/standard/verbose = 10/80/400 content rows. A manually pinned section wins.
 */
export function selectSectionItems(
  section: FileSection,
  options: { readonly density: DensityPreset; readonly pin: PinState; readonly theme: Theme },
): readonly BodyItem[] {
  const { density, pin, theme } = options;
  const rows = section.rows;
  const content = contentRowCount(rows);

  if (pin === "pinned-closed") return [];
  if (pin === "pinned-open") {
    if (rows.length <= EXPANDED_ROW_CAP) return rows;
    return [...rows.slice(0, EXPANDED_ROW_CAP), note(theme, `… 其余 ${String(rows.length - EXPANDED_ROW_CAP)} 行请打开全文查看`)];
  }

  const budget = densitySpec(density).diffSingleFileBudget;
  if (content <= budget) return rows;

  const total = note(theme, `共 ${String(content)} 行 diff [展开]`);
  if (density === "compact") return [total];

  if (density === "standard") {
    const hunks = rows.filter((row) => row.kind === "hunk").slice(0, HUNK_FOLD_LIMIT);
    return [...hunks, total];
  }

  // Verbose: first and last hunk edges, 8 rows each, with the omitted middle summarized.
  const contentIndexes: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (rows[index]?.kind !== "hunk") contentIndexes.push(index);
  }
  const headEnd = contentIndexes[Math.min(VERBOSE_EDGE_ROWS, contentIndexes.length) - 1] ?? 0;
  const tailStart = contentIndexes[Math.max(0, contentIndexes.length - VERBOSE_EDGE_ROWS)] ?? 0;
  const head = rows.slice(0, headEnd + 1);
  const tail = rows.slice(tailStart);
  const omitted = Math.max(0, content - contentRowCount(head) - contentRowCount(tail));
  return [...head, note(theme, `… 省略中间 ${String(omitted)} 行（共 ${String(content)} 行 diff） [展开]`), ...tail];
}

// ── shared renderer (used by the card and by approvals ticket #20) ───────────

export interface DiffPreviewOptions {
  readonly width: number;
  readonly theme: Theme;
  readonly density?: DensityPreset;
  readonly expanded?: boolean;
  /** Pin state overrides per display path (approvals preview leaves them auto). */
  readonly pins?: ReadonlyMap<string, PinState>;
  readonly highlight?: LineHighlightFn;
  readonly wordDiffer?: WordDiffFn;
  /** Cap each file's rows (approvals preview: first 8); omitted renders the density budget. */
  readonly rowsPerFile?: number;
}

function buildSection(input: FileChangeInput, differ: WordDiffFn): FileSection {
  const section = normalizeFileChange(input);
  const rows = section.status === "M" || section.status === "R" ? attachInlineSegments(section.rows, differ) : section.rows;
  return { ...section, rows };
}

/**
 * Renders these changes as a width-safe preview without card chrome; approvals (#20) places
 * it inside its own overlay. Every returned line is padded to exactly `width` columns.
 */
export function renderDiffPreview(changes: readonly FileChangeInput[], options: DiffPreviewOptions): readonly string[] {
  const width = Math.max(1, Math.floor(options.width));
  const theme = options.theme;
  const density = options.density ?? "standard";
  const expanded = options.expanded ?? true;
  const differ = options.wordDiffer ?? wordDiff;
  const highlight = options.highlight ?? createHighlightCode(theme);
  const renderer = new DiffRowRenderer(theme, highlight, () => 0);

  const sections = changes.map((change) => buildSection(change, differ));
  const totals = sectionTotals(sections);
  const lines: string[] = [
    truncateToWidth(
      `${theme.text(`修改 ${String(sections.length)} 个文件 · `)}${theme.green(`+${String(totals.added)}`)} ${theme.red(
        `−${String(totals.deleted)}`,
      )}`,
      width,
      "",
      true,
    ),
  ];
  for (const section of sections) {
    lines.push(truncateToWidth(fileSectionHeader(section, theme, expanded), width, "", true));
    if (!expanded) continue;
    const pin = options.pins?.get(section.displayPath) ?? "auto";
    const language = detectLanguage(section.path);
    const items =
      options.rowsPerFile === undefined
        ? selectSectionItems(section, { density, pin, theme })
        : leadingRows(section, options.rowsPerFile, theme);
    for (const item of items) {
      if (typeof item === "string") lines.push(truncateToWidth(item, width, "", true));
      else for (const row of renderer.render(item, language, width)) lines.push(truncateToWidth(row, width, "", true));
    }
  }
  return lines;
}

// ── the card ─────────────────────────────────────────────────────────────────

interface SectionModel {
  readonly section: FileSection;
  readonly pinKey: string;
  readonly language: string | undefined;
}

/** One `fileChange` Item → one 「文件修改」 card with per-file sections and pin states. */
export class FileChangeCard extends BaseCard {
  private inputs: readonly FileChangeInput[];
  private status: FileChangeStatus;
  private modelsCache: SectionModel[] | undefined;
  private readonly highlight: LineHighlightFn;
  private readonly wordDiffer: WordDiffFn;
  private readonly renderer: DiffRowRenderer;
  private sectionRows = new Map<number, string>();
  private document: FullViewDocument | undefined;

  constructor(options: FileChangeCardOptions) {
    super({ ...options, autoOpen: () => true });
    this.inputs = [...options.changes];
    this.status = options.status ?? "completed";
    this.highlight = options.highlight ?? createHighlightCode(this.context.theme);
    this.wordDiffer = options.wordDiffer ?? wordDiff;
    this.renderer = new DiffRowRenderer(this.context.theme, this.highlight, () => this.context.themeVersion);
    this.kind = this.kindFor(this.status);
  }

  get changes(): readonly FileChangeInput[] {
    return this.inputs;
  }

  get sections(): readonly FileSection[] {
    return this.ensureModels().map((model) => model.section);
  }

  /** Replaces the whole change list (`patchUpdated` is not incremental). */
  setChanges(changes: readonly FileChangeInput[]): void {
    this.inputs = [...changes];
    this.modelsCache = undefined;
    this.contentChanged();
  }

  update(patch: {
    readonly changes?: readonly FileChangeInput[];
    readonly status?: FileChangeStatus;
  }): void {
    if (patch.changes !== undefined) {
      this.inputs = [...patch.changes];
      this.modelsCache = undefined;
    }
    if (patch.status !== undefined) this.status = patch.status;
    this.kind = this.kindFor(this.status);
    this.contentChanged();
  }

  /**
   * Applies a turn-level aggregate diff (`turn/diff/updated`) to the files this card already
   * shows, in place. Unknown files are ignored so no duplicate card/section is created.
   */
  applyTurnDiff(diff: string): boolean {
    const incoming = parseUnifiedDiff(diff).files;
    if (incoming.length === 0) return false;

    const models = this.ensureModels();
    let changed = false;
    for (const parsed of incoming) {
      const oldPath = parsed.oldPath;
      const newPath = parsed.newPath;
      const status: FileSectionStatus =
        oldPath === null ? "A" : newPath === null ? "D" : oldPath !== newPath ? "R" : "M";
      const path = oldPath ?? newPath ?? "";
      if (path === "") continue;

      const index = models.findIndex((model) => pathsOverlap(model.section, oldPath, newPath));
      if (index === -1) continue;

      const rows = attachInlineSegments(parsed.rows, this.wordDiffer);
      models[index] = {
        ...(models[index] as SectionModel),
        section: {
          status,
          path,
          displayPath: status === "R" ? `${oldPath ?? ""} -> ${newPath ?? ""}` : path,
          oldPath,
          newPath,
          label: status === "A" ? "新增文件" : status === "D" ? "删除文件" : null,
          rows,
          added: parsed.added,
          deleted: parsed.deleted,
          patchText: parsed.patchText,
          binary: parsed.binary,
        },
      };
      changed = true;
    }
    if (changed) this.contentChanged();
    return changed;
  }

  toggleSection(displayPath: string): void {
    const model = this.findModel(displayPath);
    if (model === undefined) return;
    const currentlyExpanded = isExpanded(this.context.pins.get(model.pinKey), true);
    this.context.pins.toggle(model.pinKey, currentlyExpanded);
    this.contentChanged();
  }

  sectionPinState(displayPath: string): PinState {
    const model = this.findModel(displayPath);
    return model === undefined ? "auto" : this.context.pins.get(model.pinKey);
  }

  setSectionPin(displayPath: string, pin: PinState): void {
    const model = this.findModel(displayPath);
    if (model === undefined) return;
    this.context.pins.set(model.pinKey, pin);
    this.contentChanged();
  }

  /**
   * `/expand-all` · `/collapse-all` · `/reset-pins`: move every per-file section with the
   * card, so a card can never be pinned open while its sections stay pinned closed (C3).
   */
  setAllSectionPins(pin: PinState): void {
    let changed = false;
    for (const model of this.ensureModels()) {
      if (this.context.pins.get(model.pinKey) !== pin) changed = true;
      this.context.pins.set(model.pinKey, pin);
    }
    if (changed) this.contentChanged();
  }

  /**
   * Sections whose path or patch contains `needle` (case-insensitive). `/search-full` uses it
   * to reopen the matching file section before scrolling (A5, `search-and-export.md` §1.2).
   */
  sectionsMatching(needle: string): readonly string[] {
    const term = needle.trim().toLowerCase();
    if (term === "") return [];
    return this.ensureModels()
      .filter((model) =>
        `${model.section.displayPath}\n${model.section.oldPath ?? ""}\n${model.section.newPath ?? ""}\n${model.section.patchText}`
          .toLowerCase()
          .includes(term),
      )
      .map((model) => model.section.displayPath);
  }

  // ── BaseCard surface ──────────────────────────────────────────────────────

  protected override headerLeft(): string {
    const sections = this.sections;
    const totals = sectionTotals(sections);
    const theme = this.context.theme;
    return `${theme.text(`修改 ${String(sections.length)} 个文件 · `)}${theme.green(`+${String(totals.added)}`)} ${theme.red(
      `−${String(totals.deleted)}`,
    )}`;
  }

  protected override headerRight(): string {
    const theme = this.context.theme;
    switch (this.status) {
      case "inProgress":
        return theme.amber("… 未完成");
      case "failed":
        return theme.red("✗ 失败");
      case "declined":
        return theme.muted("⊘ 已拒绝");
      case "completed":
      default:
        return theme.green("✓ 完成");
    }
  }

  protected override bodyLines(innerWidth: number, expanded: boolean): readonly string[] {
    this.sectionRows = new Map();
    if (!expanded) return [];

    const rows: string[] = [];
    const models = this.ensureModels();
    for (const [index, model] of models.entries()) {
      if (index > 0) rows.push("");
      this.sectionRows.set(rows.length, model.pinKey);
      const pin = this.context.pins.get(model.pinKey);
      rows.push(fileSectionHeader(model.section, this.context.theme, isExpanded(pin, true)));
      rows.push(...this.sectionBody(model, pin, innerWidth));
    }
    return rows;
  }

  override externalPath(): string | undefined {
    return this.changes[0]?.path;
  }

  override handleMouse(event: Parameters<BaseCard["handleMouse"]>[0]): ReturnType<BaseCard["handleMouse"]> {
    if (event.type === "click" && event.button === "left" && event.y > 0) {
      const pinKey = this.sectionRows.get(event.y - 1);
      if (pinKey !== undefined) {
        const model = this.ensureModels().find((entry) => entry.pinKey === pinKey);
        if (model !== undefined) {
          if (this.context.selectCard === undefined) this.context.selectedId = this.id;
          else this.context.selectCard(this.id);
          this.toggleSectionKey(model);
          return { handled: true };
        }
      }
    }
    return super.handleMouse(event);
  }

  plainText(): string {
    return formatPatchText(this.sections);
  }

  /** Alias required by the full-card search ticket (#24); plain text is the search source. */
  override getSearchableText(): string {
    return this.plainText();
  }

  override fullViewDocument(): FullViewDocument {
    this.document ??= {
      title: `文件修改 · ${String(this.sections.length)} 个文件`,
      wrapDefault: true,
      lines: () => this.fullViewLines(),
      plainText: () => this.plainText(),
    };
    return this.document;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private kindFor(status: FileChangeStatus): "normal" | "running" | "error" {
    if (status === "inProgress") return "running";
    if (status === "failed") return "error";
    return "normal";
  }

  private ensureModels(): SectionModel[] {
    if (this.modelsCache !== undefined) return this.modelsCache;

    const used = new Map<string, number>();
    this.modelsCache = this.inputs.map((input) => {
      const section = buildSection(input, this.wordDiffer);
      const baseKey = `${this.id}::${section.displayPath}`;
      const seen = used.get(baseKey) ?? 0;
      used.set(baseKey, seen + 1);
      return {
        section,
        pinKey: seen === 0 ? baseKey : `${baseKey}#${String(seen)}`,
        language: detectLanguage(section.path),
      };
    });
    return this.modelsCache;
  }

  private findModel(displayPath: string): SectionModel | undefined {
    return this.ensureModels().find((model) => model.section.displayPath === displayPath || model.pinKey === displayPath);
  }

  private toggleSectionKey(model: SectionModel): void {
    const currentlyExpanded = isExpanded(this.context.pins.get(model.pinKey), true);
    this.context.pins.toggle(model.pinKey, currentlyExpanded);
    this.contentChanged();
  }

  private sectionBody(model: SectionModel, pin: PinState, innerWidth: number): readonly string[] {
    const items = selectSectionItems(model.section, {
      density: this.context.density,
      pin,
      theme: this.context.theme,
    });
    const rows: string[] = [];
    for (const item of items) {
      if (typeof item === "string") rows.push(item);
      else rows.push(...this.renderer.render(item, model.language, innerWidth));
    }
    return rows;
  }

  private fullViewLines(): readonly string[] {
    const lines: string[] = [];
    for (const [index, model] of this.ensureModels().entries()) {
      if (index > 0) lines.push("");
      lines.push(fileSectionHeader(model.section, this.context.theme, true));
      for (const row of model.section.rows) lines.push(this.renderer.renderFull(row, model.language));
    }
    return lines;
  }
}

function pathsOverlap(section: FileSection, oldPath: string | null, newPath: string | null): boolean {
  const known = new Set([section.path, section.oldPath, section.newPath].filter((value): value is string => value !== null));
  return (oldPath !== null && known.has(oldPath)) || (newPath !== null && known.has(newPath));
}