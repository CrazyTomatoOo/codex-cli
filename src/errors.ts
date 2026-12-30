/**
 * One `messageOf` for every module that reports an unknown thrown value.
 *
 * Eight call sites had their own identical copy; keeping it here means a future change
 * (e.g. unwrapping an AggregateError) lands everywhere at once.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
