import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

/**
 * `$CODEX_HOME/tui.toml` — the TUI's own appearance/interaction config, kept separate from
 * Codex's `config.toml`.
 *
 * Ticket #18 extends this with `[appearance]` themes, `[notifications]` and
 * `[keybindings]`; this slice only freezes the file location, the atomic write and the
 * rule that **a broken config never blocks startup** (invariant §4.10): every problem
 * degrades to the default with a warning the caller may print.
 */

export type CardStyle = "framed" | "rail";

export interface TuiConfig {
  readonly appearance: {
    readonly cardStyle: CardStyle;
  };
}

export const DEFAULT_TUI_CONFIG: TuiConfig = {
  appearance: { cardStyle: "framed" },
};

export const TUI_CONFIG_FILE_NAME = "tui.toml";

export function tuiConfigPath(configHome: string): string {
  return join(configHome, TUI_CONFIG_FILE_NAME);
}

/** `$CODEX_HOME`, else `<home>/.codex`. */
export function resolveConfigHome(env: NodeJS.ProcessEnv = process.env, fallbackHome: string = homedir()): string {
  const fromEnv = env.CODEX_HOME?.trim();
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : join(fallbackHome, ".codex");
}

export interface LoadedTuiConfig {
  readonly config: TuiConfig;
  readonly warnings: readonly string[];
  readonly path: string;
}

export async function readTuiConfig(options: { configHome: string }): Promise<LoadedTuiConfig> {
  const path = tuiConfigPath(options.configHome);
  const warnings: string[] = [];

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (!isNotFound(error)) {
      warnings.push(`无法读取 ${path}：${messageOf(error)}；已使用默认配置`);
    }
    return { config: DEFAULT_TUI_CONFIG, warnings, path };
  }

  let table: unknown;
  try {
    table = parseToml(raw);
  } catch (error) {
    warnings.push(`无法解析 ${path}：${messageOf(error)}；已使用默认配置`);
    return { config: DEFAULT_TUI_CONFIG, warnings, path };
  }

  const appearance = asRecord(asRecord(table)?.appearance);
  const rawCardStyle = appearance?.card_style;

  let cardStyle: CardStyle = DEFAULT_TUI_CONFIG.appearance.cardStyle;
  if (rawCardStyle !== undefined) {
    if (rawCardStyle === "framed" || rawCardStyle === "rail") {
      cardStyle = rawCardStyle;
    } else {
      warnings.push(
        `appearance.card_style = ${JSON.stringify(rawCardStyle)} 非法（可选 "framed" | "rail"），已回退 "${cardStyle}"`,
      );
    }
  }

  return { config: { appearance: { cardStyle } }, warnings, path };
}

/** Writes `tui.toml` atomically (temp file in the same directory, then rename). */
export async function writeTuiConfig(config: TuiConfig, options: { configHome: string }): Promise<void> {
  const path = tuiConfigPath(options.configHome);
  await mkdir(dirname(path), { recursive: true });

  const text = stringifyToml({ appearance: { card_style: config.appearance.cardStyle } });
  const temporary = `${path}.tmp-${String(process.pid)}-${String(Date.now())}`;
  try {
    await writeFile(temporary, text, "utf8");
    await rename(temporary, path);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch {
      // The temp file may never have been created.
    }
    throw error;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}