/**
 * Manual expansion state (Pin Override), stored **outside** the cards in stable-id keyed
 * maps so a card can be destroyed/rebuilt (theme switch, mount-window eviction, remount)
 * and still remember what the user pinned.
 *
 * Spec: `timeline-layout.md` §4.
 */

export type PinState = "auto" | "pinned-open" | "pinned-closed";

export type PinMap = ReadonlyMap<string, PinState>;

export class PinStore {
  private readonly states = new Map<string, PinState>();

  /** `auto` is the implicit default and is never materialised. */
  get(itemId: string): PinState {
    return this.states.get(itemId) ?? "auto";
  }

  set(itemId: string, state: PinState): void {
    if (state === "auto") {
      this.states.delete(itemId);
      return;
    }
    this.states.set(itemId, state);
  }

  /** Mouse/keyboard toggle: an expanded card becomes pinned-closed, a collapsed one opens. */
  toggle(itemId: string, currentlyExpanded: boolean): PinState {
    const next: PinState = currentlyExpanded ? "pinned-closed" : "pinned-open";
    this.states.set(itemId, next);
    return next;
  }

  /** `/reset-pins`: restore every card to the current density default. */
  clearAll(): number {
    const count = this.states.size;
    this.states.clear();
    return count;
  }

  get size(): number {
    return this.states.size;
  }

  /** Copy, so callers cannot mutate the store through the returned map. */
  snapshot(): Map<string, PinState> {
    return new Map(this.states);
  }
}

/** Resolves the three-state pin against the density's auto default. */
export function isExpanded(pin: PinState, autoOpen: boolean): boolean {
  if (pin === "pinned-open") return true;
  if (pin === "pinned-closed") return false;
  return autoOpen;
}