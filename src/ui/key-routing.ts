import { matchesKey } from "@earendil-works/pi-tui";

import type { Clock } from "../clock.js";

/**
 * `codex.defer-request` default binding (`keybindings-and-commands.md` §4.1): symmetric
 * suspend/restore of the current request modal. Handled outside this function because it
 * must work while a modal has focus, before the overlay branch.
 */
export const DEFER_REQUEST_KEY = "ctrl+t";

/**
 * The app's initial slice of the global `Esc` / `Ctrl+C` priority tree
 * (`keybindings-and-commands.md` §3.1/§3.2), plus the `alt+enter` queue action.
 *
 * Deliberately one function with named branches: ticket #21 extends this tree with modal,
 * card-selection and search layers. Branches that do not exist yet (modals, card mode,
 * overlays) are documented extension points rather than implemented here.
 */

export interface KeyRoutingHost {
  /** Current active Turn id, or null when idle. */
  readonly activeTurnId: string | null;
  /** Editor text (paste markers expanded) — non-empty means Esc only clears it. */
  editorText(): string;
  clearEditorText(): void;
  isAutocompleteOpen(): boolean;
  /** `turn/interrupt` for the active Turn (the caller applies the debounce gate). */
  interruptActiveTurn(): void;
  /** `alt+enter`: move the draft into the local queue. */
  queueInput(): void;
  /** Idle `Ctrl+C`: arm the double-press exit or perform it. */
  idleCtrlC(): void;
}

/** 1.5s local debounce for repeated interrupt requests (`interaction-approvals-steer.md` §5). */
export class InterruptGate {
  private lastTriggeredAt: number | undefined;

  constructor(
    private readonly clock: Clock,
    private readonly windowMs = 1_500,
  ) {}

  /** True exactly once per window; repeated presses inside the window are swallowed. */
  shouldTrigger(): boolean {
    const now = this.clock.now();
    if (this.lastTriggeredAt !== undefined && now - this.lastTriggeredAt < this.windowMs) return false;
    this.lastTriggeredAt = now;
    return true;
  }
}

/**
 * Routes one raw input sequence. Order is the ticket's slice of the authority table:
 * `alt+enter` (queue) → `Ctrl+C` (running interrupt / idle exit) → `Esc` (autocomplete
 * untouched → text clears only → empty + running interrupts → otherwise no-op).
 */
export function routeGlobalKey(
  data: string,
  host: KeyRoutingHost,
): { consume?: boolean; data?: string } | undefined {
  if (matchesKey(data, "alt+enter")) {
    host.queueInput();
    return { consume: true };
  }

  if (matchesKey(data, "ctrl+c")) {
    // Extension point (#21): selection copy → modal minimum-negative → card mode → here.
    if (host.activeTurnId !== null) host.interruptActiveTurn();
    else host.idleCtrlC();
    return { consume: true };
  }

  if (matchesKey(data, "escape")) {
    if (host.isAutocompleteOpen()) return undefined; // Editor closes its own completion menu.
    if (host.editorText() !== "") {
      host.clearEditorText();
      return { consume: true };
    }
    if (host.activeTurnId !== null) host.interruptActiveTurn();
    return { consume: true };
  }

  return undefined;
}
