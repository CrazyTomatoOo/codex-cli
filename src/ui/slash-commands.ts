import type { AutocompleteItem, SlashCommand } from "@earendil-works/pi-tui";

import { BUILTIN_THEME_NAMES } from "../render/palette.js";
import { DENSITY_LABELS, DENSITY_PRESETS } from "./density.js";

/**
 * The `/` command table (`keybindings-and-commands.md` §5) as data.
 *
 * The table is the single source for the help panel, the completion provider and submission
 * resolution; the app owns only the effects. Aliases are expanded into their own completion
 * candidates by `buildSlashCommandCandidates`.
 */

export interface SlashCommandSpec {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly argumentHint?: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "new", aliases: [], description: "开启新会话（当前有活跃 Turn 时需先完成或中断）" },
  { name: "resume", aliases: [], description: "恢复历史会话（无参打开选择器）", argumentHint: "[threadId]" },
  { name: "retry", aliases: [], description: "重试最近一个失败的 Turn" },
  { name: "reconnect", aliases: [], description: "手动触发断连重连（重置退避并立即尝试）" },
  { name: "quit", aliases: ["exit"], description: "立即优雅退出（绕开空闲双击 Ctrl+C）" },
  { name: "model", aliases: [], description: "查看/切换当前会话模型（不写回配置）", argumentHint: "[modelId]" },
  {
    name: "density",
    aliases: [],
    description: "切换信息密度（无参循环，仅本次会话）",
    argumentHint: "[compact|standard|verbose]",
  },
  { name: "theme", aliases: [], description: "切换主题（无参打开实时预览选择器）", argumentHint: "[themeName]" },
  {
    name: "card-style",
    aliases: ["style"],
    description: "切换卡片容器 framed / rail（写回 tui.toml）",
    argumentHint: "[framed|rail]",
  },
  {
    name: "context-style",
    aliases: [],
    description: "切换 context 指示样式 bar / ring",
    argumentHint: "[bar|ring]",
  },
  { name: "expand-all", aliases: [], description: "当前已挂载卡片全部展开（pinned-open）" },
  { name: "collapse-all", aliases: [], description: "当前已挂载卡片全部收起（pinned-closed）" },
  { name: "reset-pins", aliases: [], description: "清除全部手动固定态（同选卡态 r）" },
  { name: "search", aliases: [], description: "打开内建行搜索（仅当前展开行）", argumentHint: "[关键词]" },
  {
    name: "search-full",
    aliases: [],
    description: "全文搜索卡片原始数据（含折叠的命令输出与 diff）",
    argumentHint: "[关键词]",
  },
  { name: "prompt-prev", aliases: [], description: "跳到上一条你的消息（OSC 133）" },
  { name: "prompt-next", aliases: [], description: "跳到下一条你的消息（OSC 133）" },
  {
    name: "export",
    aliases: [],
    description: "导出 Markdown 会话记录（默认 cwd，未加 --force 不覆盖）",
    argumentHint: "[路径] [--compact] [--images] [--force]",
  },
  {
    name: "export-clipboard",
    aliases: ["copy-session"],
    description: "把完整会话 Markdown 复制到剪贴板",
  },
  { name: "fork", aliases: [], description: "分叉当前会话副本并继续" },
  {
    name: "expand-collapsed-history",
    aliases: ["expand-history"],
    description: "重新展开顶部被收起的较早 Turn（等价点击收拢占位条）",
  },
  { name: "reload-keys", aliases: [], description: "重新读取 [keybindings] 并立即热生效" },
  { name: "logs", aliases: [], description: "查看日志文件路径与末尾 20 行" },
  { name: "help", aliases: [], description: "打开快捷键与 / 命令速查面板（同 F1）" },
];

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: readonly string[];
}

/** Returns the command name and args for a `/…` input, `undefined` otherwise. */
export function parseSlashCommand(input: string): ParsedSlashCommand | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return undefined;

  const [head = "", ...args] = trimmed.slice(1).split(/\s+/);
  if (head === "") return undefined;
  return { name: head.toLowerCase(), args };
}

/** Canonical name or alias → the table entry. Case-sensitive (callers lowercase first). */
export function findSlashCommand(name: string): SlashCommandSpec | undefined {
  return SLASH_COMMANDS.find((spec) => spec.name === name || spec.aliases.includes(name));
}

export function isQuitCommand(name: string): boolean {
  return findSlashCommand(name)?.name === "quit";
}

// ── argument completions (§5) ───────────────────────────────────────────────

export interface SlashCommandProviderOptions {
  /** `/theme` suggestions in addition to the three built-ins (custom `[themes.*]` names). */
  readonly customThemeNames?: readonly string[];
  /**
   * `/model` argument suggestions. Awaitable so the caller can hit `model/list`; the app
   * wraps it with a timeout and a cache so a slow backend never blocks typing.
   */
  readonly modelCompletions?: (argumentPrefix: string) => Promise<AutocompleteItem[]> | AutocompleteItem[];
}

function item(value: string, description: string): AutocompleteItem {
  return { value, label: value, description };
}

function prefixFilter(items: readonly AutocompleteItem[], prefix: string): AutocompleteItem[] {
  const needle = prefix.trim().toLowerCase();
  if (needle === "") return [...items];
  return items.filter(
    (entry) =>
      entry.value.toLowerCase().startsWith(needle) ||
      (entry.description ?? "").toLowerCase().includes(needle),
  );
}

function staticCompletions(
  items: readonly AutocompleteItem[],
  argumentPrefix: string,
): AutocompleteItem[] | null {
  const matches = prefixFilter(items, argumentPrefix);
  return matches.length === 0 ? null : matches;
}

const MODEL_TIMEOUT_MS = 1_500;

/**
 * `model/list` argument completion with a timeout and a short cache: the sandbox/backend can
 * be slow or briefly unavailable, and the completion menu must never hang on it.
 */
export function createModelCompletions(options: {
  readonly list: () => Promise<readonly string[]>;
  readonly timeoutMs?: number;
  readonly cacheMs?: number;
  readonly now?: () => number;
}): (argumentPrefix: string) => Promise<AutocompleteItem[]> {
  let cache: { readonly at: number; readonly items: AutocompleteItem[] } | undefined;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS;

  return async (argumentPrefix) => {
    const timestamp = now();
    if (cache === undefined || timestamp - cache.at > cacheMs) {
      const timed = new Promise<readonly string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("model/list 超时"));
        }, timeoutMs);
        options.list().then(
          (models) => {
            clearTimeout(timer);
            resolve(models);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
      try {
        const models = await timed;
        cache = { at: timestamp, items: models.map((model) => item(model, "模型")) };
      } catch {
        // A failed/slow listing yields no candidates; the user can still type the id.
        return [];
      }
    }
    return prefixFilter(cache.items, argumentPrefix);
  };
}

/**
 * Every slash command plus one candidate per alias, in the shape
 * `CombinedAutocompleteProvider` consumes. Alias rows are labelled `别名，同 /xxx`; submission
 * resolves them to the canonical name through `findSlashCommand`.
 */
export function buildSlashCommandCandidates(options: SlashCommandProviderOptions = {}): SlashCommand[] {
  const themeItems: AutocompleteItem[] = [
    ...BUILTIN_THEME_NAMES.map((name) => item(name, "内置主题")),
    ...(options.customThemeNames ?? [])
      .filter((name) => !(BUILTIN_THEME_NAMES as readonly string[]).includes(name))
      .map((name) => item(name, "自定义主题")),
  ];
  const densityItems = DENSITY_PRESETS.map((preset) => item(preset, DENSITY_LABELS[preset]));
  const cardStyleItems = [item("framed", "细边框卡片"), item("rail", "左侧色条无框卡片")];
  const contextStyleItems = [item("bar", "进度条"), item("ring", "圆环")];

  const completionsFor = (spec: SlashCommandSpec): ((prefix: string) => ReturnType<typeof staticCompletions> | Promise<AutocompleteItem[]>) | undefined => {
    switch (spec.name) {
      case "density":
        return (prefix) => staticCompletions(densityItems, prefix);
      case "theme":
        return (prefix) => staticCompletions(themeItems, prefix);
      case "card-style":
        return (prefix) => staticCompletions(cardStyleItems, prefix);
      case "context-style":
        return (prefix) => staticCompletions(contextStyleItems, prefix);
      case "model":
        return options.modelCompletions;
      default:
        return undefined;
    }
  };

  const commands: SlashCommand[] = [];
  for (const spec of SLASH_COMMANDS) {
    const getArgumentCompletions = completionsFor(spec);
    commands.push({
      name: spec.name,
      description: spec.description,
      ...(spec.argumentHint === undefined ? {} : { argumentHint: spec.argumentHint }),
      ...(getArgumentCompletions === undefined ? {} : { getArgumentCompletions }),
    });
    for (const alias of spec.aliases) {
      commands.push({
        name: alias,
        description: `别名，同 /${spec.name}（${spec.description}）`,
        ...(spec.argumentHint === undefined ? {} : { argumentHint: spec.argumentHint }),
        ...(getArgumentCompletions === undefined ? {} : { getArgumentCompletions }),
      });
    }
  }
  return commands;
}