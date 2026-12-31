import { matchesKey, type TuiInputListenerResult } from "@earendil-works/pi-tui";

/**
 * The app's single global `Esc` / `Ctrl+C` priority tree
 * (`keybindings-and-commands.md` §3.1/§3.2).
 *
 * Hit-and-consume, top-down, with no fallthrough: every layer either consumes the key, hands
 * it to a focused component deliberately, or reports that it did not act. Keeping the tree
 * here (instead of inline in `handleInput`) makes the ordering testable and keeps the app's
 * input region small.
 *
 * The host methods are named after the spec's layers so the mapping stays obvious.
 */

export interface GlobalInputHost {
  // ── Ctrl+C ────────────────────────────────────────────────────────────────
  /** Layer 1: `tui.hasActiveSelection()`. Wins over every other layer. */
  hasActiveSelection(): boolean;
  /** Copies the selection, resets it and toasts; must not interrupt, close or quit. */
  copyActiveSelection(): void;

  /**
   * Layer 2, shared by both keys: what the current modal (or the built-in search overlay)
   * does with this key.
   *
   * - `dismissed`: the host closed it; the global layer consumes the key.
   * - `deferred`: the focused dialog handles the key itself (approval / question /
   *   elicitation `Esc`/`Ctrl+C` rules), so the global layer must do **nothing else**.
   * - `none`: no modal is open.
   */
  modalKeyDisposition(data: string): "dismissed" | "deferred" | "none";

  // ── card selection mode ───────────────────────────────────────────────────
  isCardMode(): boolean;
  exitCardMode(): void;

  // ── turn ──────────────────────────────────────────────────────────────────
  hasActiveTurn(): boolean;
  /** Sends `turn/interrupt`; the host applies the 1.5s debounce and ignores `-32600`. */
  interruptActiveTurn(): void;

  // ── Ctrl+C idle / Esc editor ──────────────────────────────────────────────
  /** Arms or performs the idle double-press exit. */
  idleCtrlC(): void;
  isAutocompleteOpen(): boolean;
  editorText(): string;
  clearEditorText(): void;
}

type Result = TuiInputListenerResult | undefined;

/**
 * Routes one raw input sequence through both trees. Anything that is neither `Ctrl+C` nor
 * `Esc` returns `undefined` untouched.
 */
export function routePriorityKey(data: string, host: GlobalInputHost): Result {
  if (matchesKey(data, "ctrl+c")) return routeCtrlC(host);
  if (matchesKey(data, "escape")) return routeEscape(data, host);
  return undefined;
}

function routeCtrlC(host: GlobalInputHost): Result {
  // 1. A live mouse selection is copied; the Turn keeps running and no dialog closes.
  if (host.hasActiveSelection()) {
    host.copyActiveSelection();
    return { consume: true };
  }

  // 2. A modal or the built-in search owns the key (it closes, never the TUI).
  const disposition = host.modalKeyDisposition("\x03");
  if (disposition === "dismissed") return { consume: true };
  if (disposition === "deferred") return undefined;

  // 3. Card selection mode goes back to the Editor first.
  if (host.isCardMode()) {
    host.exitCardMode();
    return { consume: true };
  }

  // 4. A running Turn is interrupted (debounced inside the host).
  if (host.hasActiveTurn()) {
    host.interruptActiveTurn();
    return { consume: true };
  }

  // 5. Idle: first press only arms the exit toast, the second one quits.
  host.idleCtrlC();
  return { consume: true };
}

function routeEscape(data: string, host: GlobalInputHost): Result {
  // 1. The modal's own rule (approval preview→decline, questions `{answers:{}}`, elicitation
  //    decline, readers/pickers close). `cancel` is never bound to Esc anywhere.
  const disposition = host.modalKeyDisposition(data);
  if (disposition === "dismissed") return { consume: true };
  if (disposition === "deferred") return undefined;

  // 2. The built-in search overlay: `dismissed` above already covers "closed and consumed",
  //    which is what keeps the key from leaking into the Editor and clearing the draft.

  // 3. Card selection mode exits back to the Editor.
  if (host.isCardMode()) {
    host.exitCardMode();
    return { consume: true };
  }

  // 4. The Editor closes its completion menu natively: do not consume, do not clear text.
  if (host.isAutocompleteOpen()) return undefined;

  // 5. Only clear the text; attachments (chips) and the running Turn stay.
  if (host.editorText() !== "") {
    host.clearEditorText();
    return { consume: true };
  }

  // 6. Empty Editor with a running Turn interrupts it.
  if (host.hasActiveTurn()) {
    host.interruptActiveTurn();
    return { consume: true };
  }

  // 7. Nothing to do.
  return undefined;
}