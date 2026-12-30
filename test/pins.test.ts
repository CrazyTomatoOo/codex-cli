import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PinStore, isExpanded, type PinState } from "../src/ui/pins.js";

describe("PinStore", () => {
  it("defaults every card to auto", () => {
    const pins = new PinStore();
    assert.equal(pins.get("cmd-1"), "auto");
    assert.equal(pins.size, 0, "auto entries are not materialised in the outer map");
  });

  it("stores pinned-open / pinned-closed by stable item id", () => {
    const pins = new PinStore();
    pins.set("cmd-1", "pinned-open");
    pins.set("cmd-2", "pinned-closed");

    assert.equal(pins.get("cmd-1"), "pinned-open");
    assert.equal(pins.get("cmd-2"), "pinned-closed");
    assert.equal(pins.size, 2);
  });

  it("toggling an expanded card pins it closed and vice versa", () => {
    const pins = new PinStore();

    pins.toggle("cmd-1", true);
    assert.equal(pins.get("cmd-1"), "pinned-closed");

    pins.toggle("cmd-1", false);
    assert.equal(pins.get("cmd-1"), "pinned-open");
  });

  it("clears all pins in one step and returns how many were reset", () => {
    const pins = new PinStore();
    pins.set("a", "pinned-open");
    pins.set("b", "pinned-closed");
    pins.set("c", "pinned-open");

    assert.equal(pins.clearAll(), 3);
    assert.equal(pins.size, 0);
    assert.equal(pins.get("a"), "auto");
    assert.equal(pins.get("b"), "auto");
  });

  it("snapshots the map for persistence/debugging without exposing mutable internals", () => {
    const pins = new PinStore();
    pins.set("a", "pinned-open");
    const snapshot = pins.snapshot();
    snapshot.set("b", "pinned-closed");

    assert.equal(pins.get("b"), "auto", "the snapshot is a copy");
  });
});

describe("pin override semantics", () => {
  const effective = (pin: PinState, autoOpen: boolean): boolean => isExpanded(pin, autoOpen);

  it("auto follows the density default", () => {
    assert.equal(effective("auto", true), true);
    assert.equal(effective("auto", false), false);
  });

  it("pinned states keep the user's choice across density switches", () => {
    assert.equal(effective("pinned-open", false), true, "compact's auto-collapsed state cannot close it");
    assert.equal(effective("pinned-closed", true), false, "verbose's auto-expanded state cannot open it");
  });

  it("clearing the pin restores the current density default", () => {
    const pins = new PinStore();
    pins.set("reasoning-1", "pinned-open");
    pins.clearAll();

    assert.equal(isExpanded(pins.get("reasoning-1"), false), false);
    assert.equal(isExpanded(pins.get("reasoning-1"), true), true);
  });
});