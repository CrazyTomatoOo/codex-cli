import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { trackTerminalFocus } from "../src/ui/terminal-focus.js";
import { MockTerminal } from "./helpers/mock-terminal.js";

describe("terminal focus tracking", () => {
  it("does not claim focus support before the terminal ever reports it", () => {
    const terminal = new MockTerminal();
    const tracker = trackTerminalFocus(terminal);
    assert.equal(tracker.supported, false);
    assert.equal(tracker.focused, null, "unknown, so no notification may be based on it");
  });

  it("learns focus reporting from the first FOCUS_IN/FOCUS_OUT and keeps input flowing", () => {
    const terminal = new MockTerminal();
    const tracker = trackTerminalFocus(terminal);
    const received: string[] = [];
    tracker.terminal.start((data) => received.push(data), () => {});
    // The wrapper is what pi-tui drives; the mock's `feed()` reaches the wrapper's handler.

    terminal.feed("\x1b[O");
    assert.equal(tracker.supported, true);
    assert.equal(tracker.focused, false);

    terminal.feed("\x1b[I");
    assert.equal(tracker.focused, true);

    terminal.feed("a");
    assert.equal(received.at(-1), "a");
  });

  it("delegates the terminal surface so pi-tui keeps working", () => {
    const terminal = new MockTerminal(120, 40);
    const tracker = trackTerminalFocus(terminal);
    assert.equal(tracker.terminal.columns, 120);
    assert.equal(tracker.terminal.rows, 40);
    tracker.terminal.write("x");
    assert.equal(terminal.all(), "x");
  });
});
