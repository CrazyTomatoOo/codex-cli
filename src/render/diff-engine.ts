/**
 * Tolerant unified-diff parsing and whole-file normalization.
 *
 * `fileChange` payloads are not uniform (`app-server-protocol` §4.4):
 * - `update` carries a unified diff, sometimes with a `Moved to: <path>` trailer;
 * - `add` / `delete` carry the **raw file content without any +/- prefixes**.
 *
 * The prototype parsed headers as content (stats off by ±1) and fed raw A/D text to the
 * parser as one giant context block. This module normalizes first, then parses, and never
 * counts file headers or `\ No newline at end of file` as diff rows.
 */

export type DiffRowKind = "hunk" | "add" | "del" | "ctx";

export interface InlineSegment {
  readonly text: string;
  readonly changed: boolean;
}

export interface DiffRow {
  readonly kind: DiffRowKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  /** Hunk header verbatim for `hunk`; marker-stripped content for every other kind. */
  readonly text: string;
  /** Set by a following `\ No newline at end of file` marker. */
  readonly noNewline: boolean;
  /** Word-level emphasis; absent for hunks, plain context and fallback rows. */
  segs?: readonly InlineSegment[];
}

export interface ParsedFile {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly rows: readonly DiffRow[];
  readonly added: number;
  readonly deleted: number;
  readonly binary: boolean;
  readonly renameFrom: string | null;
  readonly renameTo: string | null;
  readonly modeChanges: readonly string[];
  /** The file's original block (headers + hunks), for copy/aggregate matching. */
  readonly patchText: string;
}

export interface ParsedPatch {
  readonly files: readonly ParsedFile[];
}

interface MutableFile {
  oldPath: string | null;
  newPath: string | null;
  rows: DiffRow[];
  binary: boolean;
  renameFrom: string | null;
  renameTo: string | null;
  modeChanges: string[];
  sawHeader: boolean;
  hasBody: boolean;
  rawLines: string[];
}

const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Splits on `\n` only; CRLF is normalized first so `\r` never reaches a row's text. */
function toLines(patch: string): string[] {
  const normalized = patch.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function normalizePath(raw: string): string | null {
  const withoutTimestamp = raw.split("\t")[0] ?? raw;
  const trimmed = withoutTimestamp.trim();
  if (trimmed === "" || trimmed === "/dev/null") return null;
  return trimmed.replace(/^[ab]\//, "");
}

function emptyFile(): MutableFile {
  return {
    oldPath: null,
    newPath: null,
    rows: [],
    binary: false,
    renameFrom: null,
    renameTo: null,
    modeChanges: [],
    sawHeader: false,
    hasBody: false,
    rawLines: [],
  };
}

function pushRow(file: MutableFile, row: DiffRow): void {
  file.rows.push(row);
  file.hasBody = true;
}

function closeFile(files: MutableFile[], file: MutableFile): MutableFile {
  files.push(file);
  return emptyFile();
}

function parseFileHeaderLine(line: string): { oldPath: string | null; newPath: string | null } | undefined {
  const match = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
  if (match === null) return undefined;
  return { oldPath: normalizePath(match[1] ?? ""), newPath: normalizePath(match[2] ?? "") };
}

/**
 * Parses a patch that may contain several files and may omit the `diff --git` headers
 * entirely. Hunk declared counts are never enforced (streaming patches arrive partial).
 */
export function parseUnifiedDiff(patch: string): ParsedPatch {
  const files: MutableFile[] = [];
  let file = emptyFile();
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;

  const finishCurrent = (): void => {
    if (!file.hasBody && !file.sawHeader && file.oldPath === null && file.newPath === null) {
      file = emptyFile();
      return;
    }
    file = closeFile(files, file);
  };

  for (const line of toLines(patch)) {
    const gitHeader = parseFileHeaderLine(line);
    if (gitHeader !== undefined) {
      finishCurrent();
      file = emptyFile();
      file.oldPath = gitHeader.oldPath;
      file.newPath = gitHeader.newPath;
      file.sawHeader = true;
      inHunk = false;
      file.rawLines.push(line);
      continue;
    }

    if (!inHunk && line.startsWith("--- ")) {
      // A `---` line either refines the file started by `diff --git`, or delimits a bare
      // multi-file patch. Only the latter (an already-populated file) starts a new file.
      if (file.hasBody) finishCurrent();
      file.oldPath = normalizePath(line.slice(4));
      file.sawHeader = true;
      file.rawLines.push(line);
      continue;
    }
    file.rawLines.push(line);
    if (!inHunk && line.startsWith("+++ ")) {
      file.newPath = normalizePath(line.slice(4));
      file.sawHeader = true;
      continue;
    }

    if (!inHunk && isMetadataLine(line)) {
      applyMetadata(file, line);
      continue;
    }

    const hunk = HUNK_PATTERN.exec(line);
    if (hunk !== null) {
      // A new hunk inside a file: keep collecting. A hunk with no preceding header starts
      // the implicit single-file patch, so it never delimits one.
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      inHunk = true;
      pushRow(file, { kind: "hunk", oldLine: null, newLine: null, text: line, noNewline: false });
      continue;
    }

    if (line === "\\ No newline at end of file") {
      attachNoNewline(file);
      continue;
    }

    const marker = line.charAt(0);
    if (marker === "+") {
      pushRow(file, { kind: "add", oldLine: null, newLine: newNo, text: line.slice(1), noNewline: false });
      newNo += 1;
      continue;
    }
    if (marker === "-") {
      pushRow(file, { kind: "del", oldLine: oldNo, newLine: null, text: line.slice(1), noNewline: false });
      oldNo += 1;
      continue;
    }
    if (line === "" && !inHunk) continue;
    if (marker === " ") {
      pushRow(file, { kind: "ctx", oldLine: oldNo, newLine: newNo, text: line.slice(1), noNewline: false });
      oldNo += 1;
      newNo += 1;
      continue;
    }
    if (!inHunk && !file.hasBody && file.oldPath === null && file.newPath === null) {
      // A raw body with no headers at all: first line still describes the file's content.
      finishCurrent();
      oldNo = 1;
      newNo = 1;
    }
    // Unbalanced / partial context: accept it as a context row instead of throwing.
    pushRow(file, { kind: "ctx", oldLine: oldNo, newLine: newNo, text: line, noNewline: false });
    oldNo += 1;
    newNo += 1;
  }

  finishCurrent();
  return { files: files.map(finishParsedFile) };
}

function isMetadataLine(line: string): boolean {
  return (
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ") ||
    line.startsWith("Binary files ") ||
    line === "GIT binary patch" ||
    line.startsWith("literal ") ||
    line.startsWith("delta ")
  );
}

function applyMetadata(file: MutableFile, line: string): void {
  if (line.startsWith("rename from ")) file.renameFrom = normalizePath(line.slice("rename from ".length));
  else if (line.startsWith("rename to ")) file.renameTo = normalizePath(line.slice("rename to ".length));
  else if (line.startsWith("copy from ")) file.renameFrom = normalizePath(line.slice("copy from ".length));
  else if (line.startsWith("copy to ")) file.renameTo = normalizePath(line.slice("copy to ".length));
  else if (line.startsWith("old mode ") || line.startsWith("new mode ")) file.modeChanges.push(line);
  else if (line.startsWith("Binary files ")) file.binary = true;
  file.sawHeader = true;
}

function attachNoNewline(file: MutableFile): void {
  const last = file.rows.at(-1);
  if (last === undefined) return;
  const previous = last.noNewline ? last : { ...last, noNewline: true };
  file.rows[file.rows.length - 1] = previous;
}

function finishParsedFile(file: MutableFile): ParsedFile {
  let added = 0;
  let deleted = 0;
  for (const row of file.rows) {
    if (row.kind === "add") added += 1;
    else if (row.kind === "del") deleted += 1;
  }
  return {
    oldPath: file.oldPath,
    newPath: file.newPath,
    rows: file.rows,
    added,
    deleted,
    binary: file.binary,
    renameFrom: file.renameFrom,
    renameTo: file.renameTo,
    modeChanges: file.modeChanges,
    patchText: file.rawLines.join("\n"),
  };
}

// ── fileChange normalization ─────────────────────────────────────────────────

export interface FileChangeInput {
  readonly path: string;
  readonly kind: "add" | "delete" | "update";
  readonly movePath: string | null;
  readonly diff: string;
}

export type FileSectionStatus = "A" | "D" | "M" | "R";

export interface FileSection {
  readonly status: FileSectionStatus;
  readonly path: string;
  /** `M path` or, for a rename, `old -> new`. */
  readonly displayPath: string;
  readonly oldPath: string | null;
  readonly newPath: string | null;
  /** `新增文件` / `删除文件` badge; `null` for updates. */
  readonly label: string | null;
  readonly rows: readonly DiffRow[];
  /** Content rows only; hunk headers are never counted in `+A −D`. */
  readonly added: number;
  readonly deleted: number;
  /** ANSI-free standard unified patch, used by copy and search. */
  readonly patchText: string;
  readonly binary: boolean;
}

/** `"a\n"` is one line; the final newline terminates it instead of adding a blank line. */
export function splitFileLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function wholeFilePatch(status: "A" | "D", path: string, lines: readonly string[]): string {
  const count = lines.length;
  const header =
    status === "A"
      ? [`diff --git a/${path} b/${path}`, "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${count} @@`]
      : [`diff --git a/${path} b/${path}`, `--- a/${path}`, "+++ /dev/null", `@@ -1,${count} +0,0 @@`];
  const marker = status === "A" ? "+" : "-";
  return [...header, ...lines.map((line) => `${marker}${line}`)].join("\n");
}

function rowsForWholeFile(status: "A" | "D", lines: readonly string[]): DiffRow[] {
  return lines.map((line, index) =>
    status === "A"
      ? { kind: "add", oldLine: null, newLine: index + 1, text: line, noNewline: false }
      : { kind: "del", oldLine: index + 1, newLine: null, text: line, noNewline: false },
  );
}

/** Drops the protocol's `\n\nMoved to: <path>` trailer from an update patch. */
export function stripMovedToTrailer(patch: string): string {
  return patch.replace(/\n\nMoved to: .*$/s, "");
}

/** Guarantees `diff --git` + `---`/`+++` headers so copy text is a standard patch. */
function ensurePatchHeaders(patch: string, oldPath: string, newPath: string): string {
  const prefix: string[] = [];
  if (!/^diff --git /m.test(patch)) prefix.push(`diff --git a/${oldPath} b/${newPath}`);
  if (!/^--- /m.test(patch) || !/^\+\+\+ /m.test(patch)) prefix.push(`--- a/${oldPath}`, `+++ b/${newPath}`);
  const body = [...prefix, patch].filter((part) => part !== "").join("\n").replace(/\n+$/, "");
  return body === "" ? "" : `${body}\n`;
}

/**
 * Normalizes one protocol `FileUpdateChange` into rows + counts, applying the spec's
 * whole-file rule: `add`/`delete` `diff` is raw content (no markers) and becomes +/− rows.
 */
export function normalizeFileChange(change: FileChangeInput): FileSection {
  if (change.kind === "add" || change.kind === "delete") {
    const lines = splitFileLines(change.diff);
    const status = change.kind === "add" ? "A" : "D";
    return {
      status,
      path: change.path,
      displayPath: change.path,
      oldPath: change.kind === "delete" ? change.path : null,
      newPath: change.kind === "add" ? change.path : null,
      label: change.kind === "add" ? "新增文件" : "删除文件",
      rows: rowsForWholeFile(status, lines),
      added: change.kind === "add" ? lines.length : 0,
      deleted: change.kind === "delete" ? lines.length : 0,
      patchText: wholeFilePatch(status, change.path, lines),
      binary: false,
    };
  }

  const patch = stripMovedToTrailer(change.diff).replace(/\r\n/g, "\n");
  const parsed = parseUnifiedDiff(patch).files[0];
  const rename = change.movePath !== null;
  const oldPath = change.path;
  const newPath = change.movePath ?? change.path;
  const patchText = ensurePatchHeaders(parsed?.patchText ?? patch, oldPath, newPath);
  return {
    status: rename ? "R" : "M",
    path: change.path,
    displayPath: rename ? `${oldPath} -> ${newPath}` : change.path,
    oldPath,
    newPath,
    label: null,
    rows: parsed?.rows ?? [],
    added: parsed?.added ?? 0,
    deleted: parsed?.deleted ?? 0,
    patchText,
    binary: parsed?.binary ?? false,
  };
}

/**
 * Splits a turn-level aggregate patch (`turn/diff/updated`) into per-file sections. Unlike
 * `normalizeFileChange`, this is always a real patch: add/delete are inferred from a
 * `/dev/null` side instead of treating the body as raw content.
 */
export function sectionsFromPatch(patch: string): FileSection[] {
  return parseUnifiedDiff(patch).files.map((parsed) => {
    const oldPath = parsed.oldPath;
    const newPath = parsed.newPath;
    const status: FileSectionStatus =
      oldPath === null ? "A" : newPath === null ? "D" : oldPath !== newPath ? "R" : "M";
    const path = newPath ?? oldPath ?? "";
    return {
      status,
      path,
      displayPath: status === "R" ? `${oldPath ?? ""} -> ${newPath ?? ""}` : path,
      oldPath,
      newPath,
      label: status === "A" ? "新增文件" : status === "D" ? "删除文件" : null,
      rows: parsed.rows,
      added: parsed.added,
      deleted: parsed.deleted,
      patchText: ensurePatchHeaders(parsed.patchText, oldPath ?? path, newPath ?? path),
      binary: parsed.binary,
    };
  });
}

export function sectionTotals(sections: readonly FileSection[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const section of sections) {
    added += section.added;
    deleted += section.deleted;
  }
  return { added, deleted };
}

/** ANSI-free patch text for the whole item: sections joined by a blank line. */
export function formatPatchText(sections: readonly FileSection[]): string {
  return sections
    .map((section) => section.patchText)
    .filter((patch) => patch !== "")
    .join("\n");
}
