import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { hyperlink } from "@earendil-works/pi-tui";

import { defaultExportFileName } from "./markdown-export.js";

/**
 * `/export` path, overwrite and success-notice rules (`search-and-export.md` §3.4).
 *
 * Default: `process.cwd()` (the app injects it) + `codex-session-<YYYYMMDD-HHmmss>-<id8>.md`.
 * A path argument may be absolute or relative to the cwd, its parents are created with
 * `mkdir -p`, and an existing file is **never** replaced without `--force` — the caller keeps
 * the user's `/export` line in the editor so it can be fixed and retried.
 */

export interface ResolveExportPathOptions {
  readonly cwd: string;
  readonly threadId: string;
  readonly now: Date;
  /** `/export <path>` argument; omitted means the default timestamped file in `cwd`. */
  readonly pathArg?: string;
}

/** Absolute file path for this export; an existing directory argument hosts the default name. */
export function resolveExportPath(options: ResolveExportPathOptions): string {
  const defaultName = defaultExportFileName(options.threadId, options.now);
  const argument = options.pathArg;
  if (argument === undefined || argument === "") return resolve(options.cwd, defaultName);

  const absolute = isAbsolute(argument) ? argument : resolve(options.cwd, argument);
  return isDirectorySync(absolute) ? resolve(absolute, defaultName) : absolute;
}

export type WriteExportOutcome =
  | { readonly kind: "written"; readonly path: string; readonly bytes: number }
  | { readonly kind: "exists"; readonly path: string };

/** Writes the archive, honouring the no-overwrite default; parents are created first. */
export async function writeExportFile(
  absolutePath: string,
  markdown: string,
  options: { readonly force?: boolean } = {},
): Promise<WriteExportOutcome> {
  if (existsSync(absolutePath) && options.force !== true) return { kind: "exists", path: absolutePath };
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, markdown, "utf8");
  return { kind: "written", path: absolutePath, bytes: Buffer.byteLength(markdown, "utf8") };
}

export interface ParsedExportArgs {
  readonly path?: string;
  readonly compact: boolean;
  readonly images: boolean;
  readonly force: boolean;
}

/** `/export [路径] [--compact] [--images] [--force]`; ambiguous input fails loudly. */
export function parseExportArgs(args: readonly string[]): ParsedExportArgs | { readonly error: string } {
  let path: string | undefined;
  let compact = false;
  let images = false;
  let force = false;

  for (const argument of args) {
    if (argument === "--compact") compact = true;
    else if (argument === "--images") images = true;
    else if (argument === "--force") force = true;
    else if (argument.startsWith("--")) return { error: `未知参数 ${argument}（可用 --compact / --images / --force）` };
    else if (path !== undefined) return { error: "只能指定一个输出路径" };
    else path = argument;
  }

  return { path, compact, images, force };
}

/** `<file basename without .md>-assets/`, the `--images` bundle directory. */
export function assetsDirectoryFor(absoluteFilePath: string): string {
  const directory = dirname(absoluteFilePath);
  const base = absoluteFilePath.slice(directory.length).replace(/^[/\\]/, "");
  const stem = base.endsWith(".md") ? base.slice(0, -3) : base;
  return resolve(directory, `${stem}-assets`);
}

/** Timeline notice: absolute path text plus a clickable OSC 8 `file://` link, no editor launch. */
export function exportFileNotice(absolutePath: string): string {
  const url = `file://${encodeURI(absolutePath).replace(/#/g, "%23")}`;
  return `已导出 Markdown：${hyperlink(absolutePath, url)}`;
}

/** Result of `--images`: the copied files and the path replacement the exporter should apply. */
export interface ExportAssets {
  readonly directory: string;
  readonly pathFor: (sourcePath: string) => string;
  readonly copied: number;
  readonly missing: number;
}

function existsSync(path: string): boolean {
  return statSyncSafe(path) !== undefined;
}

function isDirectorySync(path: string): boolean {
  return statSyncSafe(path)?.isDirectory() === true;
}

function statSyncSafe(path: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}