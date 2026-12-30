import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { InterruptGate } from "../src/ui/interrupt-gate.js";
import { FakeClock } from "./helpers/fake-clock.js";

/**
 * The one local interrupt debounce (`interaction-approvals-steer.md` §5): Esc and Ctrl+C
 * share a gate so a burst of keys yields one `turn/interrupt`, and the window re-opens after
 * 1.5s. Extracted from the pre-#21 `key-routing.ts` slice, hence this direct unit guard.
 */
describe("InterruptGate", () => {
  it("triggers once per 1.5s window and again after it", () => {
    const clock = new FakeClock();
    const gate = new InterruptGate(clock);

    assert.equal(gate.shouldTrigger(), true, "the first press always triggers");
    assert.equal(gate.shouldTrigger(), false, "an immediate second press is swallowed");

    clock.advance(1_499);
    assert.equal(gate.shouldTrigger(), false, "still inside the window");

    clock.advance(1);
    assert.equal(gate.shouldTrigger(), true, "exactly at the window boundary a new press is allowed");
  });

  it("honours an injected window", () => {
    const clock = new FakeClock();
    const gate = new InterruptGate(clock, 10);

    assert.equal(gate.shouldTrigger(), true);
    clock.advance(9);
    assert.equal(gate.shouldTrigger(), false);
    clock.advance(1);
    assert.equal(gate.shouldTrigger(), true);
  });
});