import { randomUUID } from "node:crypto";

export type QueueState = "running" | "paused";
export type QueuePauseReason = "interrupted" | "failed" | "send-failed" | "reconnected";

export interface QueuedInput {
  readonly id: string;
  readonly text: string;
  readonly images: readonly string[];
}

/**
 * The local send queue (`interaction-approvals-steer.md` §4).
 *
 * The queue only holds drafts. Whether the head auto-fires is decided by `state`, which the
 * app pauses after an interrupted/failed Turn and resumes on an explicit user action.
 */
export class InputQueue {
  private readonly items: QueuedInput[] = [];
  private currentState: QueueState = "running";
  private currentPauseReason: QueuePauseReason | null = null;

  get size(): number {
    return this.items.length;
  }

  get first(): QueuedInput | undefined {
    return this.items[0];
  }

  get state(): QueueState {
    return this.currentState;
  }

  get pauseReason(): QueuePauseReason | null {
    return this.currentPauseReason;
  }

  enqueue(input: { text: string; images?: readonly string[] }): QueuedInput {
    const item: QueuedInput = {
      id: randomUUID(),
      text: input.text,
      images: input.images ?? [],
    };
    this.items.push(item);
    return item;
  }

  shift(): QueuedInput | undefined {
    return this.items.shift();
  }

  unshift(item: QueuedInput): void {
    this.items.unshift(item);
  }

  removeFirst(): QueuedInput | undefined {
    return this.items.shift();
  }

  clear(): void {
    this.items.length = 0;
    this.currentState = "running";
    this.currentPauseReason = null;
  }

  pause(reason: QueuePauseReason): void {
    this.currentState = "paused";
    this.currentPauseReason = reason;
  }

  resume(): void {
    this.currentState = "running";
    this.currentPauseReason = null;
  }
}
