import { backendErrorCode } from "./backend.js";

/**
 * Classification for the three `-32600` `turn/steer` conditions the spec tells us to
 * recover from (`interaction-approvals-steer.md` §4). The server only guarantees the code
 * and human-readable messages, so match the documented phrases and fall back to `data`.
 */

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dataText(error: unknown): string {
  const data = (error as { data?: unknown }).data;
  if (data === undefined) return "";
  try {
    return JSON.stringify(data) ?? "";
  } catch {
    return "";
  }
}

export function isNoActiveTurnError(error: unknown): boolean {
  return backendErrorCode(error) === -32600 && /no active turn/i.test(messageOf(error));
}

export function isExpectedTurnMismatchError(error: unknown): boolean {
  if (backendErrorCode(error) !== -32600) return false;
  return /expected active turn id/i.test(messageOf(error)) || /expectedTurnId/i.test(messageOf(error));
}

export function isNotSteerableError(error: unknown): boolean {
  if (backendErrorCode(error) !== -32600) return false;
  return /not steerable/i.test(messageOf(error)) || /activeTurnNotSteerable/i.test(dataText(error));
}
