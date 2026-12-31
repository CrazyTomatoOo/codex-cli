import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  type KeyId,
  type KeybindingDefinitions,
  type KeybindingsConfig,
} from "@earendil-works/pi-tui";

import { CUSTOM_KEYBINDING_ACTIONS, type KeybindingAction, type KeybindingScope } from "./keybinding-actions.js";

export type { KeybindingScope } from "./keybinding-actions.js";

/**
 * The single `KeybindingsManager` integration (`keybindings-and-commands.md` §1/§6).
 *
 * Downstream ids are typed through declaration merging on the **package** name, exactly as
 * the library documents; the runtime side needs the merged definitions object handed to
 * `new KeybindingsManager(...)` because the library never sees the merged type at runtime.
 */

declare module "@earendil-works/pi-tui" {
  interface Keybindings {
    "codex.queue-input": true;
    "codex.card-mode-enter": true;
    "codex.open-card-full": true;
    "codex.density-cycle": true;
    "codex.defer-request": true;
    "codex.help-open": true;
    "codex.search": true;
    "codex.search-full": true;
    "codex.search-next-full": true;
    "codex.search-prev-full": true;
    "codex.load-older-and-search": true;
    "codex.expand-collapsed-history": true;
    "codex.prompt-prev": true;
    "codex.prompt-next": true;
    "codex.export": true;
    "codex.export-clipboard": true;
    "codex.reconnect": true;
    "codex.reload-keys": true;
    "codex.card-next": true;
    "codex.card-prev": true;
    "codex.card-toggle": true;
    "codex.card-full": true;
    "codex.card-copy": true;
    "codex.card-open-external": true;
    "codex.card-reset-pins": true;
    "codex.card-help": true;
    "codex.card-exit": true;
  }
}

/**
 * Actions whose keys the library consumes inside its own components, so the app never binds
 * them globally: the scope column keeps conflict detection from comparing them with globals.
 */
const SCOPES_BY_BUILT_IN: Readonly<Record<string, KeybindingScope>> = {
  "tui.altScreen.search": "global",
  "tui.altScreen.pageUp": "global",
  "tui.altScreen.pageDown": "global",
  "tui.altScreen.halfPageUp": "global",
  "tui.altScreen.halfPageDown": "global",
  "tui.altScreen.lineUp": "global",
  "tui.altScreen.lineDown": "global",
  "tui.altScreen.previousPrompt": "global",
  "tui.altScreen.nextPrompt": "global",
  "tui.altScreen.top": "global",
  "tui.altScreen.bottom": "global",
  "tui.altScreen.searchNext": "alt-search",
  "tui.altScreen.searchPrevious": "alt-search",
  "tui.altScreen.searchClose": "alt-search",
};

/** Action id → scope. Built-ins default to `editor`, which is where the library consumes them. */
export function keybindingScope(
  id: string,
  actions: readonly KeybindingAction[] = CUSTOM_KEYBINDING_ACTIONS,
): KeybindingScope {
  const custom = actions.find((action) => action.id === id);
  if (custom !== undefined) return custom.scope;
  return SCOPES_BY_BUILT_IN[id] ?? "editor";
}

/** `Record<actionId, definition>` for the codex actions, i.e. `CUSTOM_KEYBINDINGS`. */
export function customKeybindingDefinitions(
  actions: readonly KeybindingAction[] = CUSTOM_KEYBINDING_ACTIONS,
): KeybindingDefinitions {
  const definitions: KeybindingDefinitions = {};
  for (const action of actions) {
    const defaultKeys: KeyId | KeyId[] =
      typeof action.defaultKeys === "string" ? action.defaultKeys : [...action.defaultKeys];
    definitions[action.id] = { defaultKeys, description: action.description };
  }
  return definitions;
}

/** `TUI_KEYBINDINGS` merged with the codex table — the one definitions object the app uses. */
export function mergedKeybindingDefinitions(
  actions: readonly KeybindingAction[] = CUSTOM_KEYBINDING_ACTIONS,
): KeybindingDefinitions {
  return { ...TUI_KEYBINDINGS, ...customKeybindingDefinitions(actions) };
}

// ── key id normalisation (§6.1) ──────────────────────────────────────────────

const MODIFIER_ORDER = ["alt", "ctrl", "shift"] as const;

const SPECIAL_KEYS: Readonly<Record<string, string>> = {
  escape: "escape",
  esc: "esc",
  enter: "enter",
  return: "return",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  clear: "clear",
  home: "home",
  end: "end",
  pageup: "pageUp",
  pagedown: "pageDown",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  f1: "f1",
  f2: "f2",
  f3: "f3",
  f4: "f4",
  f5: "f5",
  f6: "f6",
  f7: "f7",
  f8: "f8",
  f9: "f9",
  f10: "f10",
  f11: "f11",
  f12: "f12",
};

const SYMBOLS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?".split(""));

/**
 * Normalises one TOML key string to pi-tui `KeyId` form: modifiers lower-cased and sorted,
 * surrounding whitespace trimmed, special keys restored to their canonical camelCase
 * spelling. Returns `undefined` for anything the terminal could never emit.
 */
export function normalizeKeyId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;

  let rest = trimmed.toLowerCase();
  const seen: string[] = [];
  for (;;) {
    const match = /^(ctrl|alt|shift)\+/.exec(rest);
    if (match === null) break;
    const modifier = match[1]!;
    if (seen.includes(modifier)) return undefined;
    seen.push(modifier);
    rest = rest.slice(match[0].length);
  }

  if (rest === "") return undefined;
  // `ctrl++` is the only legal spelling with `+` inside (ctrl+plus); anything else with a
  // remaining `+` (e.g. `super+k`, `ctrl+enter key`) is not a key id.
  if (rest.includes("+") && rest !== "+") return undefined;

  let base: string | undefined;
  if (rest.length === 1 && /[a-z0-9]/.test(rest)) base = rest;
  else if (SYMBOLS.has(rest)) base = rest;
  else if (rest === "+") base = "+";
  else base = SPECIAL_KEYS[rest];
  if (base === undefined) return undefined;

  const sorted = [...seen].sort((left, right) => MODIFIER_ORDER.indexOf(left as never) - MODIFIER_ORDER.indexOf(right as never));
  return sorted.length === 0 ? base : `${sorted.join("+")}+${base}`;
}

// ── sanitising (§6.2) ────────────────────────────────────────────────────────

export interface SanitizedKeybindings {
  /** Cleaned user overrides, ready for `new KeybindingsManager(defs, userBindings)`. */
  readonly userBindings: KeybindingsConfig;
  readonly warnings: readonly string[];
}

const NON_OBJECT_WARNING = "快捷键配置格式非法（需 [keybindings] 表），已整体忽略";

/**
 * Validates the raw `[keybindings]` table. Never throws: every problem becomes a warning and
 * the offending entry alone is dropped, so a broken config can never block startup.
 */
export function sanitizeKeybindings(
  raw: unknown,
  definitions: KeybindingDefinitions = mergedKeybindingDefinitions(),
): SanitizedKeybindings {
  if (raw === undefined) return { userBindings: {}, warnings: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { userBindings: {}, warnings: [NON_OBJECT_WARNING] };
  }

  const userBindings: KeybindingsConfig = {};
  const warnings: string[] = [];

  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(id in definitions)) {
      warnings.push(`未知快捷键动作 ID: ${id}`);
      continue;
    }

    if (typeof value === "string") {
      const key = normalizeKeyId(value);
      if (key === undefined) {
        warnings.push(`快捷键 ${id} 的键名非法：${JSON.stringify(value)}，已忽略`);
        continue;
      }
      userBindings[id] = key as KeyId;
      continue;
    }

    if (Array.isArray(value)) {
      const keys: KeyId[] = [];
      let nonString = false;
      for (const entry of value) {
        if (typeof entry !== "string") {
          warnings.push(`快捷键 ${id} 的列表含非字符串项：${JSON.stringify(entry)}，已忽略`);
          nonString = true;
          continue;
        }
        const key = normalizeKeyId(entry);
        if (key === undefined) {
          warnings.push(`快捷键 ${id} 的键名非法：${JSON.stringify(entry)}，已忽略`);
          continue;
        }
        keys.push(key as KeyId);
      }
      // A non-string member means the value is not a key list at all: drop the whole entry
      // rather than silently disabling the action. An explicit `[]` (or a list whose key
      // strings were all invalid) is still preserved as the user's list after cleaning.
      if (nonString && keys.length === 0) continue;
      userBindings[id] = keys;
      continue;
    }

    warnings.push(`快捷键 ${id} 的值类型非法：${JSON.stringify(value)}，已忽略`);
  }

  return { userBindings, warnings };
}

// ── conflict detection and removal (§6.2) ────────────────────────────────────

/**
 * Keys the Editor owns by default (§4.2). A user may still bind a global action over one —
 * that is a legitimate preference — but it takes the key away from the Editor, so the help
 * panel flags the row `[覆盖编辑键]`.
 */
const EDITOR_PROTECTED_KEYS: ReadonlySet<string> = new Set([
  "ctrl+a",
  "ctrl+b",
  "ctrl+e",
  "ctrl+f",
  "ctrl+d",
  "ctrl+k",
  "ctrl+u",
  "ctrl+w",
  "ctrl+y",
  "alt+y",
  "alt+b",
  "alt+f",
  "alt+d",
  "ctrl+-",
  "ctrl+]",
  "ctrl+alt+]",
  "shift+enter",
  "ctrl+j",
  "tab",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
]);

export interface ResolveKeybindingsOptions {
  readonly actions?: readonly KeybindingAction[];
  readonly definitions?: KeybindingDefinitions;
}

export interface ResolvedKeybindings {
  /** The one manager the app installs with `setKeybindings(...)`. */
  readonly manager: KeybindingsManager;
  /** The cleaned overrides actually installed (conflicts removed). */
  readonly userBindings: KeybindingsConfig;
  readonly warnings: readonly string[];
  /** Actions that lost at least one key to a conflict → `[配置冲突]` in the help panel. */
  readonly conflictedActions: ReadonlySet<string>;
  /** Global actions the user explicitly bound over an Editor key → `[覆盖编辑键]`. */
  readonly editorOverrides: ReadonlySet<string>;
}

const MAX_CONFLICT_PASSES = 8;

function keysOfBinding(value: KeybindingsConfig[string]): readonly string[] {
  if (value === undefined) return [];
  return typeof value === "string" ? [value] : value;
}

/**
 * Sanitise → build the manager → strip same-scope conflicts.
 *
 * The library's `getConflicts()` only compares user entries with each other and never a user
 * key against a default or against the alt screen's own keys, so the effective key lists are
 * re-derived through `getKeys()` here (§6.2 explains why this check has to be ours).
 */
export function resolveKeybindings(raw: unknown, options: ResolveKeybindingsOptions = {}): ResolvedKeybindings {
  const actions = options.actions ?? CUSTOM_KEYBINDING_ACTIONS;
  const definitions = options.definitions ?? mergedKeybindingDefinitions(actions);

  const sanitized = sanitizeKeybindings(raw, definitions);
  const userBindings: KeybindingsConfig = { ...sanitized.userBindings };
  const warnings: string[] = [...sanitized.warnings];
  const conflictedActions = new Set<string>();
  const editorOverrides = new Set<string>();

  const manager = new KeybindingsManager(definitions, userBindings);

  for (const [id, value] of Object.entries(userBindings)) {
    if (keybindingScope(id, actions) !== "global") continue;
    for (const key of keysOfBinding(value)) {
      if (!EDITOR_PROTECTED_KEYS.has(key)) continue;
      editorOverrides.add(id);
      warnings.push(`[覆盖编辑键] ${id} = ${key}（已允许生效，该键不再进入输入框）`);
    }
  }

  for (let pass = 0; pass < MAX_CONFLICT_PASSES; pass += 1) {
    const claims = new Map<KeybindingScope, Map<string, Set<string>>>();
    for (const id of Object.keys(definitions)) {
      const scope = keybindingScope(id, actions);
      const byKey = claims.get(scope) ?? new Map<string, Set<string>>();
      claims.set(scope, byKey);
      for (const key of manager.getKeys(id as never)) {
        const claimants = byKey.get(key) ?? new Set<string>();
        claimants.add(id);
        byKey.set(key, claimants);
      }
    }

    let changed = false;
    for (const [scope, byKey] of claims) {
      for (const [key, claimants] of byKey) {
        if (claimants.size < 2) continue;
        const ids = [...claimants];

        // Remove the key from every side that holds it as a *user* assignment. The user's
        // explicit list is the only thing we may mutate; built-in defaults stay authoritative.
        const stripped: string[] = [];
        for (const id of ids) {
          const current = userBindings[id];
          if (current === undefined) continue;
          const keys = keysOfBinding(current);
          if (!keys.includes(key)) continue;
          const remaining = keys.filter((entry) => entry !== key);
          if (remaining.length === 0) delete userBindings[id];
          else userBindings[id] = remaining as KeyId[];
          stripped.push(id);
          conflictedActions.add(id);
        }
        if (stripped.length === 0) continue;
        warnings.push(
          `快捷键冲突：[${scope}] ${key} 被 ${ids.join(" / ")} 同时占用，已从用户配置移除`,
        );
        changed = true;
      }
    }

    if (changed) {
      manager.setUserBindings(userBindings);
      continue;
    }

    // Nothing left to strip, yet the keys still collide (for example a user list that fell
    // back to a colliding default). Disable the codex side explicitly.
    let disabled = false;
    for (const byKey of claims.values()) {
      for (const [key, claimants] of byKey) {
        if (claimants.size < 2) continue;
        for (const id of claimants) {
          if (!id.startsWith("codex.") || userBindings[id] !== undefined) continue;
          userBindings[id] = [];
          conflictedActions.add(id);
          warnings.push(`快捷键冲突：[${key}] ${id} 与其他动作仍冲突，已置空禁用`);
          disabled = true;
        }
      }
    }
    if (!disabled) break;
    manager.setUserBindings(userBindings);
  }

  return { manager, userBindings, warnings, conflictedActions, editorOverrides };
}
