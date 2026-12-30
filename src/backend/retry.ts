import type { SessionTurn } from "./session-store.js";

/**
 * Failed-turn retry input (`docs/spec/reconnect-and-retry.md` §5).
 *
 * The protocol has no `turn/retry`, so a retry is a **new** `turn/start` built from the
 * original `userMessage` content: the text items (rebuilt with `text_elements: []` by
 * `buildUserInput`) plus the `localImage` paths. The failed card itself is never rewritten.
 */

export interface RetryInput {
  readonly text: string;
  readonly images: readonly string[];
}

export interface RetryOptions {
  /** `/retry` semantics: only a turn that actually failed is retryable. */
  readonly requireFailed?: boolean;
}

export function retryInputForTurn(
  turns: readonly SessionTurn[],
  turnId: string,
  options: RetryOptions = {},
): RetryInput | undefined {
  const index = turns.findIndex((turn) => turn.id === turnId);
  if (index < 0) return undefined;
  const target = turns[index];
  if (target === undefined) return undefined;
  if (options.requireFailed === true && target.status !== "failed") return undefined;

  const own = lastUserMessageInput(target);
  if (own !== undefined) return own;

  // Fallback: the nearest user message before the failed turn (spec §5).
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const previous = turns[cursor];
    if (previous === undefined) continue;
    const input = lastUserMessageInput(previous);
    if (input !== undefined) return input;
  }
  return undefined;
}

/** The most recent `failed` turn; `/retry` never targets `interrupted` or `completed`. */
export function latestFailedTurn(turns: readonly SessionTurn[]): SessionTurn | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn?.status === "failed") return turn;
  }
  return undefined;
}

function lastUserMessageInput(turn: SessionTurn): RetryInput | undefined {
  for (let index = turn.items.length - 1; index >= 0; index--) {
    const item = turn.items[index];
    if (item?.kind !== "userMessage") continue;
    if (item.text === "" && item.images.length === 0) continue;
    return { text: item.text, images: [...item.images] };
  }
  return undefined;
}