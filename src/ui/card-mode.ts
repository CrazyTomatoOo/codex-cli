/**
 * Card selection mode state (`keybindings-and-commands.md` §2.1, `timeline-layout.md` §6).
 *
 * Pure state: the app hands in the **mounted** card ids in mount order, so the selection can
 * never point at an evicted card. Placeholder rows are filtered by the caller; keeping that
 * out of here means the mount window (#26) can change shape without touching this module.
 */

export class CardSelection {
  private active = false;
  private selected: string | null = null;

  get isActive(): boolean {
    return this.active;
  }

  get selectedId(): string | null {
    return this.selected;
  }

  /**
   * `Ctrl+O` on: focus the card nearest the top of the viewport (index 0 of the mounted
   * window unless the caller can be more precise). Returns the id it selected.
   */
  enter(ids: readonly string[], atIndex = 0): string | null {
    this.active = true;
    this.selected = ids[atIndex] ?? ids[0] ?? null;
    return this.selected;
  }

  /** `Ctrl+O` / `Esc` off: the focus goes back to the Editor, text untouched. */
  exit(): void {
    this.active = false;
    this.selected = null;
  }

  /** Mouse click: select without forcing the mode. */
  select(id: string | null): void {
    this.selected = id;
  }

  /** Next mounted card, wrapping. Inactive mode never moves. */
  next(ids: readonly string[]): string | null {
    return this.step(ids, 1);
  }

  prev(ids: readonly string[]): string | null {
    return this.step(ids, -1);
  }

  /**
   * Reconcile against the still-mounted ids: an evicted selection becomes `null` while the
   * mode stays on, so the next `j`/`↓` lands on the first visible card.
   */
  sync(ids: readonly string[]): void {
    if (this.selected !== null && !ids.includes(this.selected)) this.selected = null;
  }

  private step(ids: readonly string[], direction: 1 | -1): string | null {
    if (!this.active || ids.length === 0) return null;
    const current = this.selected === null ? -1 : ids.indexOf(this.selected);
    const nextIndex = current < 0 ? (direction === 1 ? 0 : ids.length - 1) : (current + direction + ids.length) % ids.length;
    this.selected = ids[nextIndex] ?? null;
    return this.selected;
  }
}