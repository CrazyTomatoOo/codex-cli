import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

/**
 * Wraps the Editor so a mouse click can have an app-level effect (leaving card-selection
 * mode and focusing the input, `keybindings-and-commands.md` §2.2).
 *
 * `MouseRegion` cannot do this: it dispatches to the child first and drops its own handler
 * when the child reports `handled`, which the Editor always does for a click on its text.
 * This wrapper forwards to the Editor and then notifies unconditionally.
 */
export class EditorClickRegion implements Component {
  constructor(
    private readonly child: Component,
    private readonly onClick: () => void,
  ) {}

  render(width: number): readonly string[] {
    return this.child.render(width);
  }

  invalidate(): void {
    this.child.invalidate();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const result = this.child.handleMouse?.(event);
    if (event.type === "click" && event.button === "left") this.onClick();
    return result;
  }
}
