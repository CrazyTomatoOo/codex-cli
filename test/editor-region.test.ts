import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { EditorClickRegion } from "../src/ui/editor-region.js";

const click = (): TuiMouseEvent =>
  ({ type: "click", button: "left", x: 1, y: 1, width: 40, height: 4, screenX: 1, screenY: 30, shift: false, alt: false, ctrl: false }) as TuiMouseEvent;

describe("EditorClickRegion", () => {
  it("renders through the child", () => {
    const child: Component = { render: () => ["editor"], invalidate: () => {} };
    const region = new EditorClickRegion(child, () => {});
    assert.deepEqual([...region.render(40)], ["editor"]);
  });

  it("notifies on a left click even when the Editor handled it", () => {
    let clicks = 0;
    let forwarded = 0;
    const child: Component = {
      render: () => [],
      invalidate: () => {},
      handleMouse: (): TuiMouseEventResult => {
        forwarded += 1;
        return { handled: true, focus: true };
      },
    };
    const region = new EditorClickRegion(child, () => {
      clicks += 1;
    });
    assert.deepEqual(region.handleMouse(click()), { handled: true, focus: true });
    assert.equal(forwarded, 1);
    assert.equal(clicks, 1);
  });

  it("ignores non-clicks", () => {
    let clicks = 0;
    const child: Component = { render: () => [], invalidate: () => {} };
    const region = new EditorClickRegion(child, () => {
      clicks += 1;
    });
    region.handleMouse({ ...click(), type: "press" } as TuiMouseEvent);
    assert.equal(clicks, 0);
  });
});
