import { matchesKey, type KeyId } from "@earendil-works/pi-tui";

/**
 * Data-driven keybinding actions owned by the search/export slice.
 *
 * `keybindings-and-commands.md` §1 freezes the integration shape: every custom action has an
 * `id` under the `codex.*` namespace, a `defaultKeys` value (string, string array, or `[]` for
 * "command only, user may bind it"), and a scope that decides **where** the key is consumed.
 * Ticket #27 feeds this table (via `keybindingDefinitions()`) into pi-tui's
 * `KeybindingsManager`; until then `dispatchScopedAction` is the minimal dispatcher so a key
 * can never leak across scopes — in particular the Editor's global Enter stays untouched.
 */

/** Where an action's keys are consumed. Mirrors the scope groups of §4.2. */
export type KeybindingScope =
  | "global"
  | "editor"
  | "card-mode"
  | "alt-search"
  | "full-view"
  | "approval"
  | "mcp-url"
  | "search-result";

export interface KeybindingAction {
  readonly id: string;
  /** `[]` means "no default key": the action is reachable from its slash command or a button. */
  readonly defaultKeys: KeyId | readonly KeyId[];
  readonly scope: KeybindingScope;
  readonly description: string;
}

/** Scope of the `/search-full` result overlay (`search-and-export.md` §1.2). */
export const SEARCH_RESULT_SCOPE: KeybindingScope = "search-result";

export const CUSTOM_KEYBINDING_ACTIONS: readonly KeybindingAction[] = [
  // §4.1 — the global / edit-state table. These are the only keys the app consumes globally.
  {
    id: "codex.queue-input",
    defaultKeys: "alt+enter",
    scope: "global",
    description: "运行中把当前文本与附件放入待发队列",
  },
  { id: "codex.card-mode-enter", defaultKeys: "ctrl+o", scope: "global", description: "进入/退出卡片选择态" },
  { id: "codex.open-card-full", defaultKeys: "ctrl+g", scope: "global", description: "打开选中卡片的全文查看器" },
  { id: "codex.density-cycle", defaultKeys: "f5", scope: "global", description: "循环切换信息密度（会话级）" },
  { id: "codex.defer-request", defaultKeys: "ctrl+t", scope: "global", description: "挂起/恢复当前请求弹窗" },
  { id: "codex.help-open", defaultKeys: "f1", scope: "global", description: "打开快捷键与 / 命令速查面板" },

  // Command-only actions: reachable from their slash command or a button until the user binds
  // them (`defaultKeys: []`).
  { id: "codex.search-full", defaultKeys: [], scope: "global", description: "全文搜索（/search-full）" },
  { id: "codex.search", defaultKeys: [], scope: "global", description: "内建行搜索（/search）" },
  { id: "codex.prompt-prev", defaultKeys: [], scope: "global", description: "跳到上一条你的消息" },
  { id: "codex.prompt-next", defaultKeys: [], scope: "global", description: "跳到下一条你的消息" },
  { id: "codex.export", defaultKeys: [], scope: "global", description: "导出 Markdown 会话记录（/export）" },
  {
    id: "codex.export-clipboard",
    defaultKeys: [],
    scope: "global",
    description: "复制完整会话 Markdown 到剪贴板（/export-clipboard）",
  },
  { id: "codex.reconnect", defaultKeys: [], scope: "global", description: "重新连接后台进程（/reconnect）" },
  { id: "codex.reload-keys", defaultKeys: [], scope: "global", description: "重载 [keybindings] 配置（/reload-keys）" },
  {
    id: "codex.expand-collapsed-history",
    defaultKeys: [],
    scope: "global",
    description: "展开已收拢的历史（用户可自行绑键）",
  },

  // §2.1 — card selection mode. Isolated from the global scope: `tab`, `enter` and `space`
  // here never affect the Editor because the app only dispatches them while `cardMode` is on.
  { id: "codex.card-next", defaultKeys: ["down", "j", "tab"], scope: "card-mode", description: "下一张已挂载卡片" },
  {
    id: "codex.card-prev",
    defaultKeys: ["up", "k", "shift+tab"],
    scope: "card-mode",
    description: "上一张已挂载卡片",
  },
  {
    id: "codex.card-toggle",
    defaultKeys: ["enter", "space"],
    scope: "card-mode",
    description: "展开/收起选中卡片",
  },
  { id: "codex.card-full", defaultKeys: ["f", "ctrl+g"], scope: "card-mode", description: "打开选中卡片全文查看器" },
  { id: "codex.card-copy", defaultKeys: ["c"], scope: "card-mode", description: "复制选中卡片纯文本" },
  { id: "codex.card-open-external", defaultKeys: ["o"], scope: "card-mode", description: "外部打开选中卡片的文件/链接" },
  { id: "codex.card-reset-pins", defaultKeys: ["r"], scope: "card-mode", description: "清除全部手动固定态" },
  { id: "codex.card-help", defaultKeys: ["?"], scope: "card-mode", description: "打开快捷键速查面板" },
  { id: "codex.card-exit", defaultKeys: ["escape"], scope: "card-mode", description: "退出卡片选择态，焦点归还输入框" },

  // §4.2 — `/search-full` result overlay only (the library's own search overlay is separate).
  {
    id: "codex.search-next-full",
    defaultKeys: "enter",
    scope: SEARCH_RESULT_SCOPE,
    description: "全文搜索结果：下一处命中",
  },
  {
    id: "codex.search-prev-full",
    defaultKeys: "shift+enter",
    scope: SEARCH_RESULT_SCOPE,
    description: "全文搜索结果：上一处命中",
  },
  {
    id: "codex.load-older-and-search",
    defaultKeys: [],
    scope: SEARCH_RESULT_SCOPE,
    description: "向更早多拉 10 轮继续搜",
  },
];

export function findKeybindingAction(id: string): KeybindingAction | undefined {
  return CUSTOM_KEYBINDING_ACTIONS.find((action) => action.id === id);
}

export function actionsInScope(scope: KeybindingScope): readonly KeybindingAction[] {
  return CUSTOM_KEYBINDING_ACTIONS.filter((action) => action.scope === scope);
}

function keysOf(action: KeybindingAction): readonly KeyId[] {
  // A string is a single key; an array may be empty ("command only").

  return typeof action.defaultKeys === "string" ? [action.defaultKeys] : action.defaultKeys;
}

/**
 * The action a key fires **inside one scope**, or `undefined`. Callers must pass the scope they
 * are currently in; there is deliberately no fallback to a wider scope, so a scoped Enter can
 * never be mistaken for a global one.
 */
export function dispatchScopedAction(
  scope: KeybindingScope,
  data: string,
  matches: (data: string, keyId: KeyId) => boolean = matchesKey,
  actions: readonly KeybindingAction[] = CUSTOM_KEYBINDING_ACTIONS,
): string | undefined {
  for (const action of actions) {
    if (action.scope !== scope) continue;
    for (const key of keysOf(action)) {
      if (matches(data, key)) return action.id;
    }
  }
  return undefined;
}

/** `Record<actionId, definition>` for `new KeybindingsManager({ ...TUI_KEYBINDINGS, ...custom })`. */
export function keybindingDefinitions(
  actions: readonly KeybindingAction[] = CUSTOM_KEYBINDING_ACTIONS,
): Record<string, { defaultKeys: KeyId | readonly KeyId[]; description: string }> {
  const definitions: Record<string, { defaultKeys: KeyId | readonly KeyId[]; description: string }> = {};
  for (const action of actions) {
    definitions[action.id] = { defaultKeys: action.defaultKeys, description: action.description };
  }
  return definitions;
}
