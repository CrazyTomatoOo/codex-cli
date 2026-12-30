/**
 * Tracks the single active Turn for the session.
 *
 * The ticket's fallbacks hinge on two facts this module owns: whether a Turn is running
 * (steer vs. start) and whether a `turn/start` is mid-flight (a `no active turn to steer`
 * reply during that window must queue instead of starting a second Turn).
 */
export class TurnTracker {
  private current: string | null = null;
  private startsInFlight = 0;
  private readonly completed = new Set<string>();

  get activeTurnId(): string | null {
    return this.current;
  }

  get isRunning(): boolean {
    return this.current !== null;
  }

  /** True while a `turn/start` request is awaiting its response. */
  get isStarting(): boolean {
    return this.startsInFlight > 0;
  }

  beginStart(): void {
    this.startsInFlight += 1;
  }

  endStart(): void {
    if (this.startsInFlight > 0) this.startsInFlight -= 1;
  }

  /** `turn/start` receipt or the `turn/started` notification. */
  noteStarted(turnId: string): void {
    this.current = turnId;
  }

  /** Returns false for a duplicate `turn/completed` frame. */
  noteCompleted(turnId: string): boolean {
    if (this.completed.has(turnId)) return false;
    this.completed.add(turnId);
    if (this.current === turnId) this.current = null;
    return true;
  }

  /** Server-authoritative "there is no active turn right now". */
  clearActive(): void {
    this.current = null;
  }

  reset(): void {
    this.current = null;
    this.startsInFlight = 0;
  }
}
