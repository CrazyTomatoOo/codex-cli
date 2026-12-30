/**
 * Server→client request dispatch table (`app-server-protocol` §4.6/§7).
 *
 * Two rules the wire enforces and this module encodes:
 * - An approval is answered with a `result`, never a JSON-RPC `error`: the server treats an
 *   error reply as "the approval mechanism failed" and aborts/fails the turn.
 * - Every request must be answered, including one this client version does not support;
 *   a dangling callback wedges the turn.
 */

import { asRecord, asString } from "./parse.js";

/** Sentinel a handler resolves with to say "settled locally, write no reply frame". */
export const NO_REPLY: unique symbol = Symbol("codex.no-reply");

/** The three approval kinds the TUI renders as modals. */
export type ApprovalKind = "command" | "file-change" | "permissions";

/** A well-formed v2 approval request, with its params preserved verbatim. */
export interface ApprovalRequest {
  readonly method: string;
  readonly kind: ApprovalKind;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly params: Readonly<Record<string, unknown>>;
}

const V2_APPROVAL_KINDS: Readonly<Record<string, ApprovalKind>> = {
  "item/commandExecution/requestApproval": "command",
  "item/fileChange/requestApproval": "file-change",
  "item/permissions/requestApproval": "permissions",
};

/**
 * Parses a v2 approval request, or returns `undefined` for anything else (including a
 * malformed payload missing `threadId`/`turnId`/`itemId`). Callers must still answer a
 * malformed approval — with `safeDeclineResult` — rather than leave the callback dangling.
 */
export function parseApprovalRequest(request: { method: string; params: unknown }): ApprovalRequest | undefined {
  const kind = V2_APPROVAL_KINDS[request.method];
  if (kind === undefined) return undefined;
  const params = asRecord(request.params);
  const threadId = asString(params?.threadId);
  const turnId = asString(params?.turnId);
  const itemId = asString(params?.itemId);
  if (params === undefined || threadId === undefined || turnId === undefined || itemId === undefined) {
    return undefined;
  }
  return { method: request.method, kind, threadId, turnId, itemId, params };
}

const APPROVAL_METHODS: ReadonlySet<string> = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

/** True for the five approval methods (three v2 + two legacy v1). */
export function isApprovalMethod(method: string): boolean {
  return APPROVAL_METHODS.has(method);
}

/**
 * The protocol-defined negative result for a method, or `undefined` for an unknown method.
 *
 * Approvals decline; permissions decline with the empty profile (`{permissions:{},scope:"turn"}`,
 * no `decision` field); legacy v1 approvals use the v1 `ReviewDecision` shape, which is a
 * different enum from the v2 one; the remaining v2 request types carry their own minimal
 * "nothing granted" payload.
 */
export function safeDeclineResult(method: string): unknown | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: { denied: { rejection: "client declined (legacy v1 request)" } } };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    case "item/tool/call":
      return { contentItems: [], success: false };
    case "account/chatgptAuthTokens/refresh":
      return { accessToken: "", chatgptAccountId: "", chatgptPlanType: null };
    case "attestation/generate":
      return { token: "" };
    default:
      return undefined;
  }
}