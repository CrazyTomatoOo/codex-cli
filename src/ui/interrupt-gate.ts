import type { Clock } from "../clock.js";

/**
 * 1.5s local debounce for repeated interrupt requests
 * (`interaction-approvals-steer.md` §5): Esc and Ctrl+C share one gate, so a burst of keys
 * produces exactly one `turn/interrupt`.
 */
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