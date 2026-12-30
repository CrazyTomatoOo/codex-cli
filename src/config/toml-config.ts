import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { isHexColor, resolveTheme, USER_OVERRIDABLE_TOKENS } from "../render/palette.js";
import type { DensityPreset } from "../ui/density.js";
import { isDensityPreset } from "../ui/density.js";

/**
 * `$CODEX_HOME/tui.toml` — the TUI's own appearance/interaction config, kept separate from
 * Codex's `config.toml`.
 *
 * Ticket #18 owns the appearance layer: theme name + custom `[themes.*]` overrides,
 * `card_style`, `context_indicator` and the startup density. A broken config never blocks
 * startup (invariant §4.10): every problem degrades to a default with a warning.
 */

export type CardStyle = "framed" | "rail";
export type ContextIndicator = "bar" | "ring";

export interface AppearanceConfig {
  readonly theme: string;
  readonly cardStyle: CardStyle;
  readonly contextIndicator: ContextIndicator;
  readonly defaultDensity: DensityPreset;
}

export interface TuiConfig {
  readonly appearance: AppearanceConfig;
  readonly themes: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly notifications?: NotificationsConfig;
}

export interface NotificationsConfig {
  /** Best-effort desktop notifications (`reconnect-and-retry.md` §4.3); default true. */
  readonly desktop: boolean;
}

/** Partial input accepted by `writeTuiConfig`; unspecified fields are preserved from disk. */
export interface TuiConfigInput {
  readonly appearance?: Partial<AppearanceConfig>;
  readonly themes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export const DEFAULT_TUI_CONFIG: TuiConfig = {
  appearance: {
    theme: "tokyo",
    cardStyle: "framed",
    contextIndicator: "bar",
    defaultDensity: "standard",
  },
  themes: {},
  notifications: { desktop: true },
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
  /** Raw top-level `[keybindings]` table, validated by `sanitizeKeybindings` (ticket #27). */
  readonly keybindingsRaw: unknown;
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
    return { config: DEFAULT_TUI_CONFIG, warnings, path, keybindingsRaw: undefined };
  }

  let table: unknown;
  try {
    table = parseToml(raw);
  } catch (error) {
    warnings.push(`无法解析 ${path}：${messageOf(error)}；已使用默认配置`);
    return { config: DEFAULT_TUI_CONFIG, warnings, path, keybindingsRaw: undefined };
  }

  const root = asRecord(table);
  const appearance = asRecord(root?.appearance);
  const themes = parseThemes(root?.themes);
  const notifications = asRecord(root?.notifications);
  const desktop = notifications?.desktop;

  const cardStyle = readEnum(
    appearance?.card_style,
    ["framed", "rail"] as const,
    DEFAULT_TUI_CONFIG.appearance.cardStyle,
    "appearance.card_style",
    warnings,
  );
  const contextIndicator = readEnum(
    appearance?.context_indicator,
    ["bar", "ring"] as const,
    DEFAULT_TUI_CONFIG.appearance.contextIndicator,
    "appearance.context_indicator",
    warnings,
  );
  const defaultDensity = readEnum(
    appearance?.default_density,
    ["compact", "standard", "verbose"] as const,
    DEFAULT_TUI_CONFIG.appearance.defaultDensity,
    "appearance.default_density",
    warnings,
  );

  let theme = DEFAULT_TUI_CONFIG.appearance.theme;
  const rawTheme = appearance?.theme;
  if (rawTheme !== undefined) {
    if (typeof rawTheme === "string") {
      theme = rawTheme;
    } else {
      warnings.push(`appearance.theme = ${JSON.stringify(rawTheme)} 非法（需主题名字符串），已回退 "${theme}"`);
    }
  }
  const resolved = resolveTheme(theme, themes);
  if (resolved.warning !== undefined) warnings.push(resolved.warning);
  theme = resolved.name;

  return {
    config: {
      appearance: { theme, cardStyle, contextIndicator, defaultDensity },
      themes,
      notifications: {
        desktop: typeof desktop === "boolean" ? desktop : DEFAULT_TUI_CONFIG.notifications?.desktop ?? true,
      },
    },
    warnings,
    path,
    keybindingsRaw: root?.keybindings,
  };
}

/**
 * Re-reads only the `[keybindings]` table for `/reload-keys`. A broken/missing file simply
 * yields `undefined` (the defaults stay in force); keybindings never block startup.
 */
export async function readKeybindings(configHome: string): Promise<unknown> {
  const path = tuiConfigPath(configHome);
  try {
    const raw = await readFile(path, "utf8");
    return asRecord(parseToml(raw))?.keybindings;
  } catch {
    return undefined;
  }
}

/**
 * Writes `tui.toml` atomically (temp file in the same directory, then rename).
 *
 * Only the appearance keys present in `config` are changed; unrelated sections and the
 * user's other custom themes survive the rewrite (a config write must never lose data).
 */
export async function writeTuiConfig(config: TuiConfigInput, options: { configHome: string }): Promise<void> {
  const path = tuiConfigPath(options.configHome);
  await mkdir(dirname(path), { recursive: true });

  const existing = await readExistingTable(path);
  const appearance: Record<string, unknown> = { ...(asRecord(existing.appearance) ?? {}) };
  if (config.appearance?.theme !== undefined) appearance.theme = config.appearance.theme;
  if (config.appearance?.cardStyle !== undefined) appearance.card_style = config.appearance.cardStyle;
  if (config.appearance?.contextIndicator !== undefined) appearance.context_indicator = config.appearance.contextIndicator;
  if (config.appearance?.defaultDensity !== undefined) appearance.default_density = config.appearance.defaultDensity;

  const themes: Record<string, unknown> = {
    ...(asRecord(existing.themes) ?? {}),
    ...(config.themes ?? {}),
  };

  const merged: Record<string, unknown> = {
    ...existing,
    appearance,
    ...(Object.keys(themes).length === 0 ? {} : { themes }),
  };
  if (Object.keys(appearance).length === 0) delete merged.appearance;

  const text = stringifyToml(merged);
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

async function readExistingTable(path: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path, "utf8");
    return plainRecordOf(parseToml(raw));
  } catch {
    return {};
  }
}

/** TOML parsers hand back null-prototype records; normalize so spreads merge like data. */
function plainRecordOf(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  if (record === undefined) return {};
  const plain: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    plain[key] = asRecord(entry) === undefined ? entry : plainRecordOf(entry);
  }
  return plain;
}

function parseThemes(value: unknown): Readonly<Record<string, Readonly<Record<string, string>>>> {
  const table = asRecord(value);
  if (table === undefined) return {};

  const themes: Record<string, Record<string, string>> = {};
  for (const [name, rawTheme] of Object.entries(table)) {
    const record = asRecord(rawTheme);
    if (record === undefined) continue;
    const overrides: Record<string, string> = {};
    for (const [key, rawValue] of Object.entries(record)) {
      if (!(USER_OVERRIDABLE_TOKENS as readonly string[]).includes(key)) continue;
      if (typeof rawValue !== "string") continue;
      overrides[key] = rawValue;
    }
    themes[name] = overrides;
  }
  return themes;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  label: string,
  warnings: string[],
): T {
  if (value === undefined) return fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  warnings.push(
    `${label} = ${JSON.stringify(value)} 非法（可选 ${allowed.map((item) => `"${item}"`).join(" | ")}），已回退 "${fallback}"`,
  );
  return fallback;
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

// Re-exported for callers that validate appearance values without a full config read.
export { isHexColor, isDensityPreset };
