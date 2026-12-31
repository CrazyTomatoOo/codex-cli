import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripTerminalSequences, type Component, type OverlayHandle, type OverlayOptions } from "@earendil-works/pi-tui";

import type { BackendEvent } from "../src/backend/backend.js";
import { BUILTIN_PALETTES, createTheme } from "../src/render/palette.js";
import { ApprovalQueue } from "../src/ui/overlays/approval-queue.js";
import { FakeBackend } from "./helpers/fake-backend.js";

/**
 * The serial modal FIFO (`interaction-approvals-steer.md` §3): at most one dialog, new
 * arrivals never steal focus, settling advances the queue and moves focus, and every cleanup
 * path shares one idempotent `settleServerRequest`.
 */

const theme = createTheme(BUILTIN_PALETTES.tokyo, "tokyo");
const CURRENT_THREAD = "thread-current";

class FakeHandle implements OverlayHandle {
  hidden = false;
  focused = false;
  constructor(private readonly onHide: () => void) {}
  hide(): void {
    if (this.hidden) return;
    this.hidden = true;
    this.onHide();
  }
  setHidden(value: boolean): void {
    this.hidden = value;
  }
  isHidden(): boolean {
    return this.hidden;
  }
  focus(): void {
    this.focused = true;
  }
  unfocus(): void {
    this.focused = false;
  }
  isFocused(): boolean {
    return this.focused;
  }
  getBounds(): undefined {
    return undefined;
  }
}

class FakeModalHost {
  readonly overlays: { component: Component; options: OverlayOptions | undefined; handle: FakeHandle }[] = [];
  readonly editor: Component = { render: () => [], invalidate: () => {} };
  focused: Component | null = this.editor;

  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
    const handle = new FakeHandle(() => {
      const index = this.overlays.findIndex((entry) => entry.handle === handle);
      if (index >= 0) this.overlays.splice(index, 1);
      if (this.focused === component) this.focused = this.editor;
    });
    this.overlays.push({ component, options, handle });
    handle.focused = true;
    this.focused = component;
    return handle;
  }

  setFocus(component: Component | null): void {
    this.focused = component;
  }

  get visibleCount(): number {
    return this.overlays.filter((entry) => !entry.handle.hidden).length;
  }

  get top(): Component | undefined {
    return this.overlays.at(-1)?.component;
  }
}

type ApprovalRequestEvent = Extract<BackendEvent, { type: "approval-request" }>;

function approval(
  requestId: number,
  overrides: Partial<ApprovalRequestEvent> = {},
): ApprovalRequestEvent {
  return {
    type: "approval-request",
    method: "item/commandExecution/requestApproval",
    requestId,
    kind: "command",
    threadId: CURRENT_THREAD,
    turnId: "turn-1",
    itemId: `item-${String(requestId)}`,
    params: { command: `echo ${String(requestId)}`, availableDecisions: null },
    ...overrides,
  };
}

interface Harness {
  readonly queue: ApprovalQueue;
  readonly host: FakeModalHost;
  readonly backend: FakeBackend;
  readonly dialogs: () => readonly Component[];
  readonly renderTop: () => string;
  readonly kind: (tag: string) => void;
}

function makeQueue(options: { currentThread?: string; fileChanges?: Map<string, readonly { path: string; kind: "add" | "delete" | "update"; movePath: string | null; diff: string }[]> } = {}): Harness {
  const host = new FakeModalHost();
  const backend = new FakeBackend();
  const queue = new ApprovalQueue({
    host,
    editor: host.editor,
    backend,
    theme: () => theme,
    rows: () => 24,
    columns: () => 100,
    requestRender: () => {},
    isCurrentThread: (threadId) => threadId === (options.currentThread ?? CURRENT_THREAD),
    getFileChanges: (itemId) => options.fileChanges?.get(itemId) ?? [],
  });
  return {
    queue,
    host,
    backend,
    dialogs: () => host.overlays.filter((entry) => !entry.handle.hidden).map((entry) => entry.component),
    renderTop: () => {
      const top = host.overlays.filter((entry) => !entry.handle.hidden).at(-1);
      if (top === undefined) return "";
      const lines = top.component.render(84);
      return lines.map((line) => stripTerminalSequences(line)).join("\n");
    },
    kind: (tag: string) => {
      const top = host.overlays.filter((entry) => !entry.handle.hidden).at(-1);
      (top?.component as { handleInput?: (data: string) => void } | undefined)?.handleInput?.(tag);
    },
  };
}

describe("ApprovalQueue waiting-while-deferred count (J7)", () => {
  it("is 0 until a dialog is deferred, then counts every waiting request", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(2));
    assert.equal(harness.queue.pendingWhileDeferred, 0, "nothing is deferred yet");

    harness.queue.toggleDefer(); // suspend the shown dialog
    assert.equal(harness.queue.pendingWhileDeferred, 2, "both requests still await a response");

    harness.queue.enqueue(approval(3));
    assert.equal(harness.queue.pendingWhileDeferred, 3, "an arrival while deferred is still waiting");

    harness.queue.toggleDefer(); // restore the first
    assert.equal(harness.queue.pendingWhileDeferred, 0, "resuming hides the banner row");
  });
});

describe("ApprovalQueue serial FIFO", () => {
  it("shows exactly one dialog for three concurrent approvals, in arrival order", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(2));
    harness.queue.enqueue(approval(3));

    assert.equal(harness.host.visibleCount, 1);
    assert.equal(harness.queue.pendingCount, 3);
    assert.match(harness.renderTop(), /echo 1/);
    assert.match(harness.renderTop(), /待处理 3/);

    assert.deepEqual(harness.queue.pending.map((entry) => entry.requestId), [1, 2, 3]);
  });

  it("advances to the next queued dialog and moves focus when the current one is answered", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(2));
    harness.queue.enqueue(approval(3));
    const firstDialog = harness.host.top;

    harness.kind("y");
    assert.deepEqual(harness.backend.serverRequestAnswers, [{ requestId: 1, result: { decision: "accept" } }]);
    assert.equal(harness.host.visibleCount, 1);
    assert.notEqual(harness.host.top, firstDialog);
    assert.match(harness.renderTop(), /echo 2/);
    assert.match(harness.renderTop(), /待处理 2/);
    assert.equal(harness.host.focused, harness.host.top, "focus moved to the newly presented dialog");
  });

  it("drains the queue to the Editor focus when the last request settles", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.kind("n");

    assert.equal(harness.host.visibleCount, 0);
    assert.equal(harness.host.focused, harness.host.editor);
    assert.equal(harness.queue.pendingCount, 0);
  });

  it("keeps the overlay height and width within the spec caps", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    const options = harness.host.overlays[0]?.options;

    assert.equal(options?.anchor, "center");
    assert.equal(options?.width, 84);
    assert.equal(options?.maxHeight, 18, "24 rows * 0.75");
  });

  it("settles a queued (not yet shown) request locally without touching the current dialog", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(2));
    const current = harness.host.top;

    assert.equal(harness.queue.settleServerRequest(2, { localOnly: true }), true);

    assert.equal(harness.host.top, current);
    assert.equal(harness.queue.pendingCount, 1);
    assert.deepEqual(harness.backend.serverRequestAnswers, [], "localOnly writes no RPC reply");
  });

  it("is idempotent for duplicate and late serverRequest/resolved deliveries", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.kind("y");

    assert.equal(harness.queue.settleServerRequest(1), false, "already answered");
    assert.equal(harness.queue.settleServerRequest(999), false, "never seen");
    assert.equal(harness.queue.settleServerRequest(1, { localOnly: true }), false);
    assert.equal(harness.backend.serverRequestAnswers.length, 1);
  });

  it("sweeps a completed turn's leftovers, declining unanswered requests and leaving other turns", () => {
    const harness = makeQueue();
    const other = approval(2, { turnId: "turn-2" });
    harness.queue.enqueue(approval(1, { turnId: "turn-1" }));
    harness.queue.enqueue(other);
    harness.queue.enqueue(approval(3, { turnId: "turn-1" }));

    harness.queue.settleTurn("turn-1");

    assert.deepEqual(harness.queue.pending.map((entry) => entry.requestId), [2]);
    assert.deepEqual(harness.backend.serverRequestAnswers, [
      { requestId: 1, result: { decision: "decline" } },
      { requestId: 3, result: { decision: "decline" } },
    ]);
    assert.match(harness.renderTop(), /echo 2/);
  });

  it("refuses a request for another thread: no modal, safe decline and a log line", () => {
    const harness = makeQueue({ currentThread: CURRENT_THREAD });
    harness.queue.enqueue(approval(7, { threadId: "thread-other" }));

    assert.equal(harness.host.visibleCount, 0);
    assert.deepEqual(harness.backend.serverRequestAnswers, [{ requestId: 7, result: { decision: "decline" } }]);
    assert.match(harness.backend.logs.join("\n"), /thread-other/);
  });

  it("answers a permissions refusal with the empty profile and no decision field", () => {
    const harness = makeQueue();
    harness.queue.enqueue(
      approval(1, {
        kind: "permissions",
        method: "item/permissions/requestApproval",
        params: { permissions: { network: { enabled: true }, fileSystem: null }, cwd: "/repo", reason: null },
      }),
    );
    harness.kind("n");

    assert.deepEqual(harness.backend.serverRequestAnswers, [
      { requestId: 1, result: { permissions: {}, scope: "turn" } },
    ]);
  });

  it("shows the interrupt scrim and disables the dialog until it settles", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));

    harness.queue.noteInterruptSent();
    assert.match(harness.renderTop(), /正在中断/);
    harness.kind("y");
    assert.deepEqual(harness.backend.serverRequestAnswers, []);

    harness.queue.settleServerRequest(1, { localOnly: true });
    assert.equal(harness.host.visibleCount, 0);
    assert.equal(harness.host.focused, harness.host.editor);
  });

  it("clears everything on external cleanup without writing replies when localOnly", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(2));

    harness.queue.clear({ localOnly: true });

    assert.equal(harness.queue.pendingCount, 0);
    assert.equal(harness.host.visibleCount, 0);
    assert.equal(harness.backend.serverRequestAnswers.length, 0);
  });

  it("ignores a duplicate delivery of the same request id", () => {
    const harness = makeQueue();
    harness.queue.enqueue(approval(1));
    harness.queue.enqueue(approval(1));

    assert.equal(harness.queue.pendingCount, 1);
    assert.equal(harness.host.visibleCount, 1);
  });

  it("builds a file-change dialog from the item's captured changes", () => {
    const changes = new Map([
      ["item-2", [{ path: "src/a.ts", kind: "add" as const, movePath: null, diff: "a\nb\n" }]],
    ]);
    const harness = makeQueue({ fileChanges: changes });
    harness.queue.enqueue(
      approval(2, { kind: "file-change", method: "item/fileChange/requestApproval", params: { grantRoot: null, reason: null } }),
    );

    assert.match(harness.renderTop(), /文件修改审批/);
    assert.match(harness.renderTop(), /src\/a\.ts/);
  });
});