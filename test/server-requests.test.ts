import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FakeClock } from "./helpers/fake-clock.js";
import { RpcClient, type RpcClientOptions } from "../src/protocol/rpc-client.js";
import { NO_REPLY, isApprovalMethod, safeDeclineResult } from "../src/protocol/server-requests.js";

/**
 * The client-side server-request dispatch (`interaction-approvals-steer.md` §0/§1.4,
 * `app-server-protocol` §7): every request gets a `result`, never a JSON-RPC `error`, and
 * an unanswered approval is a safe decline instead of a hang.
 */

interface Harness {
  readonly client: RpcClient;
  readonly writes: string[];
  readonly violations: string[];
  frames(): Record<string, unknown>[];
  server(frame: unknown): void;
}

function makeClient(overrides: Partial<RpcClientOptions> = {}): Harness {
  const writes: string[] = [];
  const violations: string[] = [];
  const client = new RpcClient({
    write: (line) => writes.push(line),
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
    clock: new FakeClock(),
    onProtocolViolation: (message) => violations.push(message),
    ...overrides,
  });
  return {
    client,
    writes,
    violations,
    frames: () => writes.map((line) => JSON.parse(line) as Record<string, unknown>),
    server: (frame) => client.handleChunk(`${JSON.stringify(frame)}\n`),
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("safeDeclineResult", () => {
  it("answers each approval method with its protocol-defined negative result", () => {
    assert.deepEqual(safeDeclineResult("item/commandExecution/requestApproval"), { decision: "decline" });
    assert.deepEqual(safeDeclineResult("item/fileChange/requestApproval"), { decision: "decline" });
    assert.deepEqual(safeDeclineResult("item/permissions/requestApproval"), {
      permissions: {},
      scope: "turn",
    });
  });

  it("answers legacy v1 approvals with a v1 ReviewDecision, never the v2 enum", () => {
    const command = safeDeclineResult("execCommandApproval") as Record<string, unknown>;
    assert.deepEqual(Object.keys(command), ["decision"]);
    assert.deepEqual(command.decision, { denied: { rejection: "client declined (legacy v1 request)" } });

    const patch = safeDeclineResult("applyPatchApproval") as Record<string, unknown>;
    assert.deepEqual(patch.decision, { denied: { rejection: "client declined (legacy v1 request)" } });
  });

  it("answers the non-approval request types a first version may receive", () => {
    assert.deepEqual(safeDeclineResult("item/tool/requestUserInput"), { answers: {} });
    assert.deepEqual(safeDeclineResult("mcpServer/elicitation/request"), {
      action: "decline",
      content: null,
      _meta: null,
    });
    assert.deepEqual(safeDeclineResult("item/tool/call"), { contentItems: [], success: false });
    assert.deepEqual(safeDeclineResult("account/chatgptAuthTokens/refresh"), {
      accessToken: "",
      chatgptAccountId: "",
      chatgptPlanType: null,
    });
    assert.deepEqual(safeDeclineResult("attestation/generate"), { token: "" });
  });

  it("has no safe result for an unknown method (the caller logs and still replies)", () => {
    assert.equal(safeDeclineResult("some/future/request"), undefined);
  });

  it("recognises exactly the five approval methods", () => {
    const approvals = [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "execCommandApproval",
      "applyPatchApproval",
    ];
    for (const method of approvals) assert.equal(isApprovalMethod(method), true, method);
    for (const method of ["item/tool/requestUserInput", "mcpServer/elicitation/request", "item/tool/call"]) {
      assert.equal(isApprovalMethod(method), false, method);
    }
  });
});

describe("RpcClient server-request dispatch", () => {
  it("answers an unhandled approval with a result frame, never an error envelope", () => {
    const harness = makeClient();
    harness.server({ method: "item/commandExecution/requestApproval", id: 7, params: {} });

    const reply = harness.frames().at(-1);
    assert.deepEqual(reply, { id: 7, result: { decision: "decline" } });
    assert.equal("error" in (reply ?? {}), false);
  });

  it("answers an unhandled permissions approval with the empty permissions payload", () => {
    const harness = makeClient();
    harness.server({ method: "item/permissions/requestApproval", id: 3, params: {} });

    assert.deepEqual(harness.frames().at(-1), {
      id: 3,
      result: { permissions: {}, scope: "turn" },
    });
  });

  it("returns the handler's result verbatim for an approval answered by the UI", async () => {
    const harness = makeClient();
    harness.client.onServerRequest(() => ({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } } }));

    harness.server({ method: "item/commandExecution/requestApproval", id: 2, params: {} });
    await flush();

    assert.deepEqual(harness.frames().at(-1), {
      id: 2,
      result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "status"] } } },
    });
  });

  it("writes nothing when the handler settles the request locally (NO_REPLY)", async () => {
    const harness = makeClient();
    harness.client.onServerRequest(() => NO_REPLY);
    const before = harness.writes.length;

    harness.server({ method: "item/fileChange/requestApproval", id: 5, params: {} });
    await flush();

    assert.equal(harness.writes.length, before);
  });

  it("falls back to the safe decline when the handler throws on an approval", () => {
    const harness = makeClient();
    harness.client.onServerRequest(() => {
      throw new Error("UI crashed while opening the dialog");
    });

    harness.server({ method: "item/commandExecution/requestApproval", id: 9, params: {} });

    assert.deepEqual(harness.frames().at(-1), { id: 9, result: { decision: "decline" } });
  });

  it("still answers an unknown method with a result and reports the violation instead of hanging", () => {
    const harness = makeClient();
    harness.server({ method: "some/future/request", id: 4, params: {} });

    const reply = harness.frames().at(-1);
    assert.equal(reply?.id, 4);
    assert.equal("error" in (reply ?? {}), false);
    assert.equal("result" in (reply ?? {}), true);
    assert.match(harness.violations.join("\n"), /some\/future\/request/);
  });
});