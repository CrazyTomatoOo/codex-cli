import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  customKeybindingDefinitions,
  mergedKeybindingDefinitions,
  normalizeKeyId,
  resolveKeybindings,
  sanitizeKeybindings,
} from "../src/ui/keybindings.js";

/**
 * `[keybindings]` tolerance rules (`keybindings-and-commands.md` §6.1/§6.2).
 *
 * The seam is the pure sanitise function: bad config degrades to defaults with warnings and
 * never blocks startup. The manager is built from the sanitised bindings afterwards.
 */

const all = mergedKeybindingDefinitions();

describe("key id normalisation", () => {
  it("lower-cases and sorts modifiers", () => {
    assert.equal(normalizeKeyId("Ctrl+Shift+F"), "ctrl+shift+f");
    assert.equal(normalizeKeyId("Shift+Ctrl+F"), "ctrl+shift+f");
    assert.equal(normalizeKeyId("ALT+Enter"), "alt+enter");
    assert.equal(normalizeKeyId(" ctrl+o "), "ctrl+o");
  });

  it("normalises special-key casing to the KeyId spelling", () => {
    assert.equal(normalizeKeyId("pageup"), "pageUp");
    assert.equal(normalizeKeyId("CTRL+HOME"), "ctrl+home");
    assert.equal(normalizeKeyId("Shift+Tab"), "shift+tab");
  });

  it("accepts the three documentation-allowed modifiers only", () => {
    assert.equal(normalizeKeyId("super+k"), undefined);
    assert.equal(normalizeKeyId("cmd+k"), undefined);
    assert.equal(normalizeKeyId("ctrl+super+k"), undefined);
  });

  it("rejects malformed strings", () => {
    for (const value of ["", " ", "ctrl+", "ctrl+shift", "nope", "ctrl+enter key"]) {
      assert.equal(normalizeKeyId(value), undefined, JSON.stringify(value));
    }
  });

  it("accepts the plus key itself, as the library's parser does", () => {
    assert.equal(normalizeKeyId("+"), "+");
    assert.equal(normalizeKeyId("ctrl++"), "ctrl++");
  });

  it("accepts single printable keys used by the card-selection scope", () => {
    for (const value of ["j", "k", "f", "c", "o", "r", "?", "space", "enter"]) {
      assert.equal(normalizeKeyId(value), value, value);
    }
  });
});

describe("sanitizeKeybindings", () => {
  it("is a no-op for a missing or empty table", () => {
    assert.deepEqual(sanitizeKeybindings(undefined, all), { userBindings: {}, warnings: [] });
    assert.deepEqual(sanitizeKeybindings({}, all), { userBindings: {}, warnings: [] });
  });

  it("ignores a non-object table wholesale with a warning", () => {
    for (const raw of ["ctrl+o", 42, ["ctrl+o"], true]) {
      const result = sanitizeKeybindings(raw, all);
      assert.deepEqual(result.userBindings, {}, "nothing is applied");
      assert.equal(result.warnings.length, 1, `${JSON.stringify(raw)} warns once`);
    }
  });

  it("keeps the three legal value forms", () => {
    const result = sanitizeKeybindings(
      {
        "codex.card-mode-enter": "Ctrl+O",
        "tui.altScreen.previousPrompt": ["Ctrl+Shift+Up", "ctrl+up"],
        "codex.density-cycle": [],
      },
      all,
    );
    assert.deepEqual(result.userBindings["codex.card-mode-enter"], "ctrl+o");
    assert.deepEqual(result.userBindings["tui.altScreen.previousPrompt"], ["ctrl+shift+up", "ctrl+up"]);
    assert.deepEqual(result.userBindings["codex.density-cycle"], [], "[] is explicit disable");
    assert.deepEqual(result.warnings, []);
  });

  it("ignores an unknown action id with the spec's exact warning", () => {
    const result = sanitizeKeybindings({ "codex.nope": "f9" }, all);
    assert.deepEqual(result.userBindings, {});
    assert.deepEqual(result.warnings, ["未知快捷键动作 ID: codex.nope"]);
  });

  it("drops invalid key strings but keeps the valid ones in the same list", () => {
    const result = sanitizeKeybindings(
      { "tui.altScreen.previousPrompt": ["ctrl+up", "cmd+up", ""] },
      all,
    );
    assert.deepEqual(result.userBindings["tui.altScreen.previousPrompt"], ["ctrl+up"]);
    assert.equal(result.warnings.length, 2, result.warnings.join(" | "));
    assert.match(result.warnings.join("\n"), /cmd\+up/);
  });

  it("ignores non-string/non-array values", () => {
    const result = sanitizeKeybindings(
      { "codex.card-mode-enter": 42, "codex.density-cycle": true, "codex.help-open": { a: 1 } },
      all,
    );
    assert.deepEqual(result.userBindings, {});
    assert.equal(result.warnings.length, 3);
  });

  it("treats an object value as invalid per key rather than a global failure", () => {
    const result = sanitizeKeybindings({ "codex.card-mode-enter": "ctrl+o", "codex.help-open": [1] }, all);
    assert.deepEqual(result.userBindings["codex.card-mode-enter"], "ctrl+o");
    assert.equal(result.userBindings["codex.help-open"], undefined);
    assert.equal(result.warnings.length, 1);
  });
});

describe("definitions", () => {
  it("merges TUI_KEYBINDINGS with the codex action table", () => {
    assert.ok(all["codex.card-mode-enter"]);
    assert.ok(all["tui.altScreen.search"], "the built-in table is present");
  });

  it("only names codex.* ids for custom actions", () => {
    for (const id of Object.keys(customKeybindingDefinitions())) assert.match(id, /^codex\./);
  });

  it("matches the spec's §4.1 default key table", () => {
    const defs = customKeybindingDefinitions();
    assert.deepEqual(defs["codex.queue-input"].defaultKeys, "alt+enter");
    assert.deepEqual(defs["codex.card-mode-enter"].defaultKeys, "ctrl+o");
    assert.deepEqual(defs["codex.open-card-full"].defaultKeys, "ctrl+g");
    assert.deepEqual(defs["codex.density-cycle"].defaultKeys, "f5");
    assert.deepEqual(defs["codex.defer-request"].defaultKeys, "ctrl+t");
    assert.deepEqual(defs["codex.help-open"].defaultKeys, "f1");
    assert.deepEqual(all["tui.altScreen.search"].defaultKeys, "ctrl+shift+f");
    assert.deepEqual(all["tui.altScreen.previousPrompt"].defaultKeys, ["ctrl+shift+up", "ctrl+up"]);
    assert.deepEqual(all["tui.altScreen.pageUp"].defaultKeys, "pageUp");
    assert.deepEqual(all["tui.altScreen.top"].defaultKeys, "ctrl+home");
    assert.deepEqual(all["tui.altScreen.bottom"].defaultKeys, "ctrl+end");
  });

  it("keeps the documented empty defaults empty", () => {
    for (const id of [
      "tui.altScreen.halfPageUp",
      "tui.altScreen.halfPageDown",
      "tui.altScreen.lineUp",
      "tui.altScreen.lineDown",
      "tui.editor.historyPrevious",
      "tui.editor.historyNext",
      "codex.reconnect",
      "codex.search-full",
      "codex.expand-collapsed-history",
      "codex.load-older-and-search",
    ]) {
      assert.deepEqual(all[id].defaultKeys, [], id);
    }
  });
});
describe("scope conflicts", () => {
  it("removes a key claimed by two actions in one scope from both user assignments", () => {
    const result = resolveKeybindings({
      "codex.help-open": "f5",
      "codex.density-cycle": "f5",
    });
    assert.deepEqual(result.manager.getKeys("codex.help-open"), ["f1"], "falls back to its default");
    assert.deepEqual(result.manager.getKeys("codex.density-cycle"), ["f5"], "default is f5 again");
    assert.ok(result.conflictedActions.has("codex.help-open"));
    assert.ok(result.conflictedActions.has("codex.density-cycle"));
    assert.equal(result.warnings.length > 0, true, result.warnings.join(" | "));
  });

  it("keeps the remaining keys of a partially conflicting list", () => {
    const result = resolveKeybindings({
      "codex.help-open": ["ctrl+o", "f9"],
      "codex.card-mode-enter": ["ctrl+o"],
    });
    assert.deepEqual(result.manager.getKeys("codex.help-open"), ["f9"]);
    assert.deepEqual(result.manager.getKeys("codex.card-mode-enter"), ["ctrl+o"]);
    assert.ok(result.conflictedActions.has("codex.card-mode-enter"));
  });

  it("strips a custom global action bound to a key the alt screen consumes first", () => {
    const result = resolveKeybindings({ "codex.help-open": "ctrl+shift+f" });
    assert.deepEqual(result.manager.getKeys("codex.help-open"), ["f1"]);
    assert.ok(result.conflictedActions.has("codex.help-open"));
    assert.match(result.warnings.join("\n"), /ctrl\+shift\+f/);
  });

  it("does not compare card-selection keys with the global scope", () => {
    // `codex.card-full` shares ctrl+g with `codex.open-card-full`, and `tab` with the Editor.
    const result = resolveKeybindings({});
    assert.deepEqual(result.manager.getKeys("codex.card-full"), ["f", "ctrl+g"]);
    assert.deepEqual(result.manager.getKeys("codex.open-card-full"), ["ctrl+g"]);
    assert.deepEqual(result.manager.getKeys("codex.card-next"), ["down", "j", "tab"]);
    assert.equal(result.conflictedActions.size, 0);
  });

  it("allows and flags an explicit Editor protected key override", () => {
    const result = resolveKeybindings({ "codex.help-open": "ctrl+f" });
    assert.deepEqual(result.manager.getKeys("codex.help-open"), ["ctrl+f"], "an explicit override wins");
    assert.equal(result.conflictedActions.has("codex.help-open"), false, "not a conflict");
    assert.ok(result.editorOverrides.has("codex.help-open"));
    assert.match(result.warnings.join("\n"), /覆盖编辑键/);
  });

  it("does not flag a card-selection key that merely matches an Editor key", () => {
    // `tab` is a card-mode default; only *global* user overrides are Editor-protected.
    const result = resolveKeybindings({});
    assert.equal(result.editorOverrides.size, 0);
  });

  it("preserves an explicit disable through the conflict pass", () => {
    const result = resolveKeybindings({ "codex.density-cycle": [] });
    assert.deepEqual(result.manager.getKeys("codex.density-cycle"), []);
  });

  it("keeps startup warnings for unknown ids alongside conflicts", () => {
    const result = resolveKeybindings({ "codex.nope": "f9", "codex.help-open": "f5", "codex.density-cycle": "f5" });
    assert.match(result.warnings.join("\n"), /未知快捷键动作 ID: codex\.nope/);
    assert.ok(result.conflictedActions.has("codex.help-open"));
  });
});
