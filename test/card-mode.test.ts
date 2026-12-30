import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CardSelection } from "../src/ui/card-mode.js";

/**
 * `keybindings-and-commands.md` §2.1 — card selection mode state.
 *
 * The selection walks the **mounted** cards the app hands in (mount order), so windowing
 * changes can never make it point at an evicted card. Placeholder rows are filtered by the
 * caller; this module only deals in ids.
 */

describe("card selection mode", () => {
  it("starts inactive and unselected", () => {
    const selection = new CardSelection();
    assert.equal(selection.isActive, false);
    assert.equal(selection.selectedId, null);
  });

  it("enters on the card nearest the top of the viewport", () => {
    const selection = new CardSelection();
    assert.equal(selection.enter(["a", "b", "c"]), "a");
    assert.equal(selection.isActive, true);
    assert.equal(selection.selectedId, "a");
  });

  it("can start from an explicit viewport index", () => {
    const selection = new CardSelection();
    assert.equal(selection.enter(["a", "b", "c"], 2), "c");
  });

  it("enters without a selection when nothing is mounted", () => {
    const selection = new CardSelection();
    assert.equal(selection.enter([]), null);
    assert.equal(selection.isActive, true, "the mode still toggles");
  });

  it("moves to the next/previous mounted card and wraps", () => {
    const selection = new CardSelection();
    selection.enter(["a", "b", "c"], 1);
    assert.equal(selection.selectedId, "b");
    assert.equal(selection.next(["a", "b", "c"]), "c");
    assert.equal(selection.next(["a", "b", "c"]), "a", "wraps to the first card");
    assert.equal(selection.prev(["a", "b", "c"]), "c", "wraps backwards");
  });

  it("starts from the first card when the selection was evicted", () => {
    const selection = new CardSelection();
    selection.enter(["a"]);
    selection.sync(["b", "c"]);
    assert.equal(selection.selectedId, null, "the evicted id is cleared");
    assert.equal(selection.isActive, true, "but the mode stays on");
    assert.equal(selection.next(["b", "c"]), "b");
  });

  it("keeps navigating when the selected card survives a sync", () => {
    const selection = new CardSelection();
    selection.enter(["a", "b"]);
    selection.sync(["a", "b", "c"]);
    assert.equal(selection.selectedId, "a");
    assert.equal(selection.next(["a", "b", "c"]), "b");
  });

  it("exits back to the Editor and forgets the selection", () => {
    const selection = new CardSelection();
    selection.enter(["a"]);
    selection.exit();
    assert.equal(selection.isActive, false);
    assert.equal(selection.selectedId, null);
  });

  it("selects a card without forcing card mode (mouse click)", () => {
    const selection = new CardSelection();
    selection.select("b");
    assert.equal(selection.selectedId, "b");
    assert.equal(selection.isActive, false);
  });

  it("ignores movement while inactive", () => {
    const selection = new CardSelection();
    assert.equal(selection.next(["a", "b"]), null);
    assert.equal(selection.isActive, false);
  });
});