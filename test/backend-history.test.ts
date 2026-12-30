import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexBackend } from "../src/backend/codex-backend.js";
import { FakeTransport } from "./helpers/fake-transport.js";

const CWD = "/tmp/codex-tui-work";
const THREAD = "01a2c761-9004-7892-bd68-22997978cdaa";

const initResult = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

async function open(): Promise<{ transport: FakeTransport; backend: CodexBackend }> {
  const transport = new FakeTransport();
  const opening = CodexBackend.open({
    transport,
    cwd: CWD,
    clientInfo: { name: "codex_pitui", version: "0.0.1" },
  });
  transport.server({ id: 0, result: initResult });
  const backend = await opening;
  return { transport, backend };
}

function resumeResponse(threadId: string, historyMode = "paginated"): Record<string, unknown> {
  return {
    result: {
      thread: {
        id: threadId,
        preview: "history",
        historyMode,
        model: "gpt-6.3-astra",
        modelProvider: "openai",
        reasoningEffort: "medium",
        cwd: CWD,
        status: { type: "idle" },
        turns: [],
      },
      model: "gpt-6.3-astra",
      modelProvider: "openai",
      cwd: CWD,
      approvalPolicy: "on-request",
      sandbox: { type: "readOnly", networkAccess: false },
      reasoningEffort: "medium",
    },
  };
}

describe("CodexBackend history methods", () => {
  it("resumes with only threadId + excludeTurns and adopts the resumed thread", async () => {
    const { transport, backend } = await open();

    const resuming = backend.resumeThread(THREAD);
    const request = transport.lastFrame();
    assert.equal(request?.method, "thread/resume");
    assert.deepEqual(request?.params, { threadId: THREAD, excludeTurns: true });

    transport.server({ id: 1, ...resumeResponse(THREAD) });
    const info = await resuming;
    assert.equal(info.threadId, THREAD);
    assert.equal(info.historyMode, "paginated");
    assert.equal(info.modelProvider, "openai");
    assert.equal(info.threadStatus, "idle", "the status rides on the resume reply (C1)");

    const starting = backend.startTurn({ text: "continue" });
    assert.equal((transport.lastFrame()?.params as { threadId?: string }).threadId, THREAD);
    transport.server({ id: 2, result: { turn: { id: "turn-9" } } });
    assert.deepEqual(await starting, { turnId: "turn-9" });
  });

  it("retries the resume with the current provider passed explicitly", async () => {
    const { transport, backend } = await open();

    const resuming = backend.resumeThread(THREAD, { modelProvider: "current-provider" });
    assert.deepEqual(transport.lastFrame()?.params, {
      threadId: THREAD,
      excludeTurns: true,
      modelProvider: "current-provider",
    });
    transport.server({ id: 1, ...resumeResponse(THREAD) });
    await resuming;
  });

  it("forks without hydrating turns and continues in the new thread", async () => {
    const { transport, backend } = await open();

    const forking = backend.forkThread(THREAD);
    const request = transport.lastFrame();
    assert.equal(request?.method, "thread/fork");
    assert.deepEqual(request?.params, { threadId: THREAD, excludeTurns: true });

    transport.server({ id: 1, ...resumeResponse("forked-thread") });
    const info = await forking;
    assert.equal(info.threadId, "forked-thread");

    const starting = backend.startTurn({ text: "forked" });
    assert.equal((transport.lastFrame()?.params as { threadId?: string }).threadId, "forked-thread");
    transport.server({ id: 2, result: { turn: { id: "turn-1" } } });
    await starting;
  });
});