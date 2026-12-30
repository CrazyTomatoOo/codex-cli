import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { matchesKey } from "@earendil-works/pi-tui";

import {
  CUSTOM_KEYBINDING_ACTIONS,
  dispatchScopedAction,
  findKeybindingAction,
  keybindingDefinitions,
  type KeybindingAction,
} from "../src/ui/keybinding-actions.js";

const SHIFT_ENTER = "\x1b[13;2u";

const keysOf = (action: KeybindingAction): readonly string[] =>
  typeof action.defaultKeys === "string" ? [action.defaultKeys] : action.defaultKeys;

describe("keybinding action table", () => {
  it("declares the full-text result actions in their own scope", () => {
    const next = findKeybindingAction("codex.search-next-full");
    const previous = findKeybindingAction("codex.search-prev-full");
    assert.equal(next?.scope, "search-result");
    assert.equal(previous?.scope, "search-result");
    assert.deepEqual(keysOf(next!), ["enter"]);
    assert.deepEqual(keysOf(previous!), ["shift+enter"]);
  });

  it("leaves command-only actions unbound until the user configures them", () => {
    for (const id of ["codex.search-full", "codex.load-older-and-search", "codex.export", "codex.export-clipboard"]) {
      const action = findKeybindingAction(id);
      assert.ok(action, `${id} is in the table`);
      assert.deepEqual(keysOf(action!), [], `${id} has no default key`);
    }
  });

  it("never takes an Editor protected key or the built-in search key globally", () => {
    // Scope-aware since card selection mode (§2.1) legitimately owns `tab`/`enter`/`space`
    // *inside its own scope*; the global/edit state must still keep them for the Editor.
    const taken = new Set<string>();
    for (const action of CUSTOM_KEYBINDING_ACTIONS) {
      if (action.scope !== "global") continue;
      for (const key of keysOf(action)) taken.add(key);
    }
    // `tui.altScreen.search` stays `ctrl+shift+f` and `ctrl+f` stays the Editor's cursorRight.
    assert.equal(taken.has("ctrl+shift+f"), false);
    assert.equal(taken.has("ctrl+f"), false);
    assert.equal(taken.has("tab"), false);
    assert.equal(taken.has("pageup"), false);
  });

  it("binds the card-selection keys inside the card-mode scope only", () => {
    const cardKeys = (id: string): readonly string[] => keysOf(findKeybindingAction(id)!);
    assert.deepEqual(cardKeys("codex.card-next"), ["down", "j", "tab"]);
    assert.deepEqual(cardKeys("codex.card-prev"), ["up", "k", "shift+tab"]);
    assert.deepEqual(cardKeys("codex.card-toggle"), ["enter", "space"]);
    for (const action of CUSTOM_KEYBINDING_ACTIONS) {
      if (action.scope === "card-mode") continue;
      const keys = keysOf(action);
      assert.equal(keys.includes("j"), false, `${action.id} must not take the card key j globally`);
      assert.equal(keys.includes("tab"), false, `${action.id} must not take tab outside card mode`);
    }
  });

  it("exposes a definitions object the future KeybindingsManager can consume", () => {
    const definitions = keybindingDefinitions();
    assert.deepEqual(definitions["codex.search-next-full"], {
      defaultKeys: "enter",
      description: findKeybindingAction("codex.search-next-full")?.description,
    });
    assert.equal(Object.keys(definitions).length, CUSTOM_KEYBINDING_ACTIONS.length);
  });
});

describe("scoped key dispatch", () => {
  it("maps enter and shift+enter to next/previous inside the result overlay only", () => {
    assert.equal(dispatchScopedAction("search-result", "\r"), "codex.search-next-full");
    assert.equal(dispatchScopedAction("search-result", SHIFT_ENTER), "codex.search-prev-full");
  });

  it("returns undefined for the same keys in every other scope", () => {
    // `card-mode` is deliberately excluded: §2.1 assigns `Enter`/`Space` to expand/collapse
    // there, so the scoped dispatcher must resolve it to `codex.card-toggle` in that scope.
    for (const scope of ["global", "editor", "alt-search", "full-view", "approval"] as const) {
      assert.equal(dispatchScopedAction(scope, "\r"), undefined, `${scope} must not consume enter`);
      assert.equal(dispatchScopedAction(scope, SHIFT_ENTER), undefined, `${scope} must not consume shift+enter`);
    }
    assert.equal(dispatchScopedAction("card-mode", "\r"), "codex.card-toggle");
  });

  it("accepts an injected matcher so callers can reuse the manager's key set", () => {
    const seen: string[] = [];
    const matcher = (data: string, key: string): boolean => {
      seen.push(key);
      return key === "shift+enter" && data === SHIFT_ENTER;
    };
    assert.equal(dispatchScopedAction("search-result", SHIFT_ENTER, matcher), "codex.search-prev-full");
    assert.equal(seen.includes("enter"), true);
    // A user who rebinds the action is honoured by the same dispatcher.
    const rebound: KeybindingAction[] = [
      { id: "codex.search-next-full", defaultKeys: ["ctrl+n"], scope: "search-result", description: "next" },
    ];
    assert.equal(
      dispatchScopedAction("search-result", "\x0e", matchesKey, rebound),
      "codex.search-next-full",
    );
    assert.equal(dispatchScopedAction("search-result", "\r", matchesKey, rebound), undefined);
  });
});
