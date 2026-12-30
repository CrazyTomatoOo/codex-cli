import type { Component, OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui";

import type { BackendClient, BackendEvent } from "../../backend/backend.js";
import { systemClock, type Clock } from "../../clock.js";
import { declineResultFor, PendingRequestStore, type PendingRequestEntry } from "../../backend/pending-requests.js";
import type { FileChangeInput } from "../../render/diff-engine.js";
import type { Theme } from "../../render/palette.js";
import { ApprovalDialogBase } from "./approval-dialog.js";
import { CommandApprovalDialog } from "./approval-command.js";
import { FileChangeApprovalDialog } from "./approval-file-change.js";
import { PermissionsApprovalDialog } from "./approval-permissions.js";

/**
 * The serial modal FIFO (`interaction-approvals-steer.md` §3).
 *
 * One dialog on screen at most. New arrivals only enter `pendingServerRequests`; they never
 * replace the current dialog nor steal focus, and background streaming keeps rendering.
 * `settleServerRequest` is the single idempotent cleanup used by every path: a local answer,
 * `serverRequest/resolved`, the `turn/completed` sweep, and disconnect cleanup.
 */

/** The slice of `TuiAltScreen` the queue needs; a fake implements it in tests. */
export interface ApprovalModalHost {
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
  setFocus(component: Component | null): void;
}

export type ApprovalRequestEvent = Extract<BackendEvent, { type: "approval-request" }>;

export interface ApprovalQueueOptions {
  readonly host: ApprovalModalHost;
  readonly editor: Component;
  readonly backend: BackendClient;
  readonly theme: () => Theme;
  readonly rows: () => number;
  readonly columns: () => number;
  readonly requestRender: () => void;
  readonly isCurrentThread: (threadId: string) => boolean;
  /** Snapshot of a fileChange item's changes at approval time (empty when not available). */
  readonly getFileChanges: (itemId: string) => readonly FileChangeInput[];
  /** Clears entry timers on settle; defaults to the system clock. */
  readonly clock?: Clock;
}

interface ActiveDialog {
  readonly entry: PendingRequestEntry;
  readonly dialog: ApprovalDialogBase;
  readonly handle: OverlayHandle;
}

export class ApprovalQueue {
  private readonly options: ApprovalQueueOptions;
  private readonly clock: Clock;
  private readonly store = new PendingRequestStore();
  /** Request ids whose answer was already written; their settle must not write a second one. */
  private readonly answered = new Set<string>();
  private active: ActiveDialog | undefined;
  /** Sticky until every pending request settles: an interrupt masks dialogs that arrive late. */
  private interrupting = false;

  constructor(options: ApprovalQueueOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
  }

  get pending(): readonly PendingRequestEntry[] {
    return this.store.list();
  }

  get pendingCount(): number {
    return this.store.size;
  }

  /** The dialog currently on screen (whose focused component receives input). */
  get activeDialog(): ApprovalDialogBase | undefined {
    return this.active?.dialog;
  }

  enqueue(request: ApprovalRequestEvent): void {
    if (!this.options.isCurrentThread(request.threadId)) {
      // Single-session first version: never modal a foreign thread, and never leave its
      // callback hanging.
      this.options.backend.log(
        `# approval request for thread ${request.threadId} ignored (current thread is another); replied with a safe decline`,
      );
      this.options.backend.answerServerRequest(request.requestId, declineResultFor(request.kind));
      return;
    }

    const added = this.store.add({
      requestId: request.requestId,
      kind: request.kind,
      threadId: request.threadId,
      turnId: request.turnId,
      itemId: request.itemId,
      params: request.params,
    });
    if (!added) return; // Duplicate delivery of an already-pending id.

    if (this.active === undefined) this.presentNext();
    this.options.requestRender();
  }

  /**
   * The single idempotent cleanup. Removes the entry and its timers, hides its dialog,
   * refocuses the next queued dialog or the Editor, and — unless `localOnly` or the request
   * was already answered — writes a safe decline so the server callback never dangles.
   */
  settleServerRequest(requestId: number | string, options: { localOnly?: boolean } = {}): boolean {
    const entry = this.store.settle(requestId);
    if (entry === undefined) return false;

    const key = String(requestId);
    const wasActive = this.active?.entry === entry;
    if (wasActive) {
      const active = this.active as ActiveDialog;
      this.active = undefined;
      active.handle.hide();
    }

    for (const timer of entry.timers ?? []) this.clock.clearTimeout(timer);

    if (!this.answered.has(key) && options.localOnly !== true) {
      this.options.backend.answerServerRequest(entry.requestId, declineResultFor(entry.kind));
    }
    this.answered.delete(key);
    if (this.store.size === 0) this.interrupting = false;

    if (wasActive) {
      this.presentNext();
      if (this.active === undefined) this.options.host.setFocus(this.options.editor);
    }
    this.options.requestRender();
    return true;
  }

  /** `turn/completed` fallback sweep: settle every leftover of that turn. */
  settleTurn(turnId: string): void {
    for (const entry of this.store.list().filter((pending) => pending.turnId === turnId)) {
      this.settleServerRequest(entry.requestId);
    }
  }

  /** External cleanup (shutdown/disconnect). `localOnly` writes no replies. */
  clear(options: { localOnly?: boolean } = {}): void {
    for (const entry of this.store.list()) {
      this.settleServerRequest(entry.requestId, options);
    }
    this.interrupting = false;
    if (this.active === undefined) this.options.host.setFocus(this.options.editor);
  }

  /**
   * `turn/interrupt` was just sent: mask the dialog and disable its buttons until the server
   * resolves the request (`serverRequest/resolved`) or the turn completes.
   */
  noteInterruptSent(): void {
    this.interrupting = true;
    this.active?.dialog.setInterrupting(true);
    this.options.requestRender();
  }

  private answer(entry: PendingRequestEntry, result: unknown): void {
    const key = String(entry.requestId);
    if (this.answered.has(key)) return;
    if (this.store.get(entry.requestId) === undefined) return; // Resolved while rendering.
    this.answered.add(key);
    this.options.backend.answerServerRequest(entry.requestId, result);
    this.settleServerRequest(entry.requestId);
  }

  private presentNext(): void {
    if (this.active !== undefined) return;
    const entry = this.store.first();
    if (entry === undefined) return;

    const dialog = this.createDialog(entry);
    const maxHeight = Math.max(6, Math.floor(this.options.rows() * 0.75));
    const width = Math.min(84, Math.floor(this.options.columns() * 0.92));
    const handle = this.options.host.showOverlay(dialog, {
      width: Math.max(20, width),
      maxHeight,
      anchor: "center",
      margin: 1,
    });
    // The map entry owns the presentation handle (and the timers a future wizard slice adds).
    entry.presentation = handle;
    this.active = { entry, dialog, handle };
    if (this.interrupting) dialog.setInterrupting(true);
  }

  private createDialog(entry: PendingRequestEntry): ApprovalDialogBase {
    const shared = {
      theme: this.options.theme(),
      maxHeight: Math.max(6, Math.floor(this.options.rows() * 0.75)),
      pendingCount: () => this.store.size,
      requestRender: this.options.requestRender,
      onDecide: (result: unknown) => this.answer(entry, result),
    };
    switch (entry.kind) {
      case "command":
        return new CommandApprovalDialog({ ...shared, params: entry.params });
      case "file-change":
        return new FileChangeApprovalDialog({
          ...shared,
          params: entry.params,
          changes: this.options.getFileChanges(entry.itemId),
        });
      case "permissions":
        return new PermissionsApprovalDialog({ ...shared, params: entry.params });
    }
  }
}
