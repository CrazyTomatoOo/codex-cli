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
