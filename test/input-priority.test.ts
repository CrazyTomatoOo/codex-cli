import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { routePriorityKey, type GlobalInputHost } from "../src/ui/input-priority.js";

/**
 * `keybindings-and-commands.md` §3.1/§3.2 — the two global priority trees, one layer at a
 * time. The seam is the routing function plus a scripted host, so each layer is asserted by
 * "what did the host do and was the key consumed".
 */

const CTRL_C = "\x03";
const ESC = "\x1b";

interface ScriptedHost extends GlobalInputHost {
  readonly log: string[];
}

function makeHost(overrides: Partial<GlobalInputHost> = {}): ScriptedHost {
  const log: string[] = [];
  const record = (name: string) => {
    log.push(name);
  };
  return {
    log,
    hasActiveSelection: () => false,
    copyActiveSelection: () => record("copy-selection"),
    modalKeyDisposition: () => "none",
    isCardMode: () => false,
    exitCardMode: () => record("exit-card-mode"),
    hasActiveTurn: () => false,
    interruptActiveTurn: () => record("interrupt"),
    idleCtrlC: () => record("idle-ctrl-c"),
    isAutocompleteOpen: () => false,
    editorText: () => "",
    clearEditorText: () => record("clear-editor"),
    ...overrides,
  };
}

describe("Ctrl+C priority (§3.1)", () => {
  it("layer 1: copies an active selection and never interrupts, closes or quits", () => {
    const host = makeHost({
      hasActiveSelection: () => true,
      modalKeyDisposition: () => "dismissed",
      hasActiveTurn: () => true,
    });
    assert.deepEqual(routePriorityKey(CTRL_C, host), { consume: true });
    assert.deepEqual(host.log, ["copy-selection"]);
  });

  it("layer 2: the focused modal owns the key and nothing else runs", () => {
    const host = makeHost({
      modalKeyDisposition: () => "deferred",
      hasActiveTurn: () => true,
    });
    assert.equal(routePriorityKey(CTRL_C, host), undefined, "the dialog's handleInput gets it");
    assert.deepEqual(host.log, []);
  });

  it("layer 2: an app-owned overlay is dismissed and the key is consumed", () => {
    const host = makeHost({
      modalKeyDisposition: () => "dismissed",
      isCardMode: () => true,
      hasActiveTurn: () => true,
    });
    assert.deepEqual(routePriorityKey(CTRL_C, host), { consume: true });
    assert.deepEqual(host.log, []);
  });

  it("layer 3: exits card-selection mode before touching the running Turn", () => {
    const host = makeHost({ isCardMode: () => true, hasActiveTurn: () => true });
    assert.deepEqual(routePriorityKey(CTRL_C, host), { consume: true });
    assert.deepEqual(host.log, ["exit-card-mode"]);
  });

  it("layer 4: interrupts an active Turn", () => {
    const host = makeHost({ hasActiveTurn: () => true });
    assert.deepEqual(routePriorityKey(CTRL_C, host), { consume: true });
    assert.deepEqual(host.log, ["interrupt"]);
  });

  it("layer 5: idle arms the double-press exit", () => {
    const host = makeHost();
    assert.deepEqual(routePriorityKey(CTRL_C, host), { consume: true });
    assert.deepEqual(host.log, ["idle-ctrl-c"]);
  });

  it("never falls through idle exit when any higher layer matched", () => {
    for (const overrides of [
      { hasActiveSelection: () => true },
      { modalKeyDisposition: () => "dismissed" as const },
      { isCardMode: () => true },
      { hasActiveTurn: () => true },
    ]) {
      const host = makeHost(overrides);
      routePriorityKey(CTRL_C, host);
      assert.equal(host.log.includes("idle-ctrl-c"), false);
    }
  });
});

describe("Esc priority (§3.2)", () => {
  it("layer 1: defers to the modal's own rule", () => {
    const host = makeHost({ modalKeyDisposition: () => "deferred", editorText: () => "draft" });
    assert.equal(routePriorityKey(ESC, host), undefined);
    assert.deepEqual(host.log, []);
  });

  it("layer 1: consumes when the host dismissed the modal itself", () => {
    const host = makeHost({ modalKeyDisposition: () => "dismissed", editorText: () => "draft" });
    assert.deepEqual(routePriorityKey(ESC, host), { consume: true });
    assert.deepEqual(host.log, []);
  });

  it("layer 3: exits card mode", () => {
    const host = makeHost({ isCardMode: () => true, editorText: () => "draft" });
    assert.deepEqual(routePriorityKey(ESC, host), { consume: true });
    assert.deepEqual(host.log, ["exit-card-mode"]);
  });

  it("layer 4: lets the Editor close its own completion menu without clearing text", () => {
    const host = makeHost({ isAutocompleteOpen: () => true, editorText: () => "draft" });
    assert.equal(routePriorityKey(ESC, host), undefined);
    assert.deepEqual(host.log, [], "neither clears the text nor interrupts");
  });

  it("layer 5: clears a non-empty Editor only", () => {
    const host = makeHost({ editorText: () => "draft", hasActiveTurn: () => true });
    assert.deepEqual(routePriorityKey(ESC, host), { consume: true });
    assert.deepEqual(host.log, ["clear-editor"]);
  });

  it("layer 6: an empty Editor interrupts the running Turn", () => {
    const host = makeHost({ hasActiveTurn: () => true });
    assert.deepEqual(routePriorityKey(ESC, host), { consume: true });
    assert.deepEqual(host.log, ["interrupt"]);
  });

  it("layer 7: otherwise does nothing at all", () => {
    const host = makeHost();
    assert.equal(routePriorityKey(ESC, host), undefined);
    assert.deepEqual(host.log, []);
  });
});

describe("unrelated keys", () => {
  it("are not touched by the priority tree", () => {
    const host = makeHost({ hasActiveSelection: () => true, hasActiveTurn: () => true });
    assert.equal(routePriorityKey("a", host), undefined);
    assert.deepEqual(host.log, []);
  });
});