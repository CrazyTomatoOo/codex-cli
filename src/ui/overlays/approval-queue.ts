import type { Component, OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui";

import type { BackendClient, BackendEvent } from "../../backend/backend.js";
import { systemClock, type Clock } from "../../clock.js";
import {
  declineResultFor,
  PendingRequestStore,
  type PendingRequestEntry,
} from "../../backend/pending-requests.js";
import {
  emptyUserInputResult,
  parseElicitationRequest,
  parseUserInputRequest,
} from "../../backend/user-questions.js";
import type { FileChangeInput } from "../../render/diff-engine.js";
import type { Theme } from "../../render/palette.js";
import { CommandApprovalDialog } from "./approval-command.js";
import { FileChangeApprovalDialog } from "./approval-file-change.js";
import { PermissionsApprovalDialog } from "./approval-permissions.js";
import { ElicitationFormDialog } from "./elicitation-form.js";
import { ElicitationUrlDialog } from "./elicitation-url.js";
import { QuestionWizardDialog } from "./question-wizard.js";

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
export type UserRequestEvent = Extract<BackendEvent, { type: "user-request" }>;
export type RequestEvent = ApprovalRequestEvent | UserRequestEvent;

/** A dialog the queue can present; approvals also expose the interrupt scrim. */
type DialogComponent = Component & { setInterrupting?(value: boolean): void };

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
  /** Opens the browser for `mode: "url"` elicitations; defaults to a no-op. */
  readonly openUrl?: (url: string) => void;
}

interface ActiveDialog {
  readonly entry: PendingRequestEntry;
  readonly dialog: DialogComponent;
  readonly handle: OverlayHandle;
}

export class ApprovalQueue {
  private readonly options: ApprovalQueueOptions;
  private readonly clock: Clock;
  private readonly store = new PendingRequestStore();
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
  get activeDialog(): DialogComponent | undefined {
    return this.active?.dialog;
  }

  enqueue(request: RequestEvent): void {
    if (!this.options.isCurrentThread(request.threadId)) {
      // Single-session first version: never modal a foreign thread, and never leave its
      // callback hanging.
      this.options.backend.log(
        `# server request for thread ${request.threadId} ignored (current thread is another); replied with a safe decline`,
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

    const wasActive = this.active?.entry === entry;
    if (wasActive) {
      const active = this.active as ActiveDialog;
      this.active = undefined;
      active.handle.hide();
    }

    for (const timer of entry.timers ?? []) {
      // Entries may hold a timeout, an interval or both; both clocks accept either id, and
      // clearing twice is harmless.
      this.clock.clearTimeout(timer);
      this.clock.clearInterval(timer);
    }

    if (options.localOnly !== true) {
      this.options.backend.answerServerRequest(entry.requestId, declineResultFor(entry.kind));
    }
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
  clear(options: { localOnly?: boolean } = {}): number {
    let settled = 0;
    for (const entry of this.store.list()) {
      if (this.settleServerRequest(entry.requestId, options)) settled += 1;
    }
    this.interrupting = false;
    if (this.active === undefined) this.options.host.setFocus(this.options.editor);
    return settled;
  }

  /**
   * `turn/interrupt` was just sent: mask the dialog and disable its buttons until the server
   * resolves the request (`serverRequest/resolved`) or the turn completes.
   */
  noteInterruptSent(): void {
    this.interrupting = true;
    this.active?.dialog.setInterrupting?.(true);
    this.options.requestRender();
  }

  /**
   * How many requests are waiting **while at least one dialog is deferred**; 0 when nothing
   * is suspended (the banner row is then hidden). The banner reports the whole waiting set,
   * not just the parked entry: `⏸ N 个请求等待响应` must not under-count work still queued
   * behind the deferred dialog (J7 renamed it so the name matches the value).
   */
  get pendingWhileDeferred(): number {
    return this.store.suspendedCount === 0 ? 0 : this.store.size;
  }

  /**
   * `codex.defer-request` (`Ctrl+T`): with a dialog showing, suspend it without answering;
   * with none showing but a suspended request present, restore the first suspended one.
   */
  toggleDefer(): "suspended" | "resumed" | "none" {
    const activeEntry = this.active?.entry;
    if (this.active !== undefined && activeEntry !== undefined && activeEntry.suspended !== true) {
      this.suspendActive();
      return "suspended";
    }
    if (this.restoreDeferred()) return "resumed";
    return "none";
  }

  /** Restores the first suspended request (banner click and the `Ctrl+T` resume half). */
  restoreDeferred(): boolean {
    const entry = this.store.firstSuspended();
    if (entry === undefined) return false;
    this.store.resume(entry.requestId);

    if (this.active?.entry === entry) {
      // The dialog instance was hidden, not destroyed: its drafts, selection and cursor are
      // exactly where the user left them, and only the countdown needs restarting.
      this.active.handle.setHidden(false);
      this.options.host.setFocus(this.active.dialog);
      this.resumeCountdown(entry, this.active.dialog);
    } else {
      this.presentNext();
      if (this.active === undefined) this.options.host.setFocus(this.options.editor);
    }
    this.options.requestRender();
    return true;
  }

  private suspendActive(): void {
    const active = this.active;
    if (active === undefined) return;
    this.store.suspend(active.entry.requestId);
    this.pauseCountdown(active.entry);
    active.handle.setHidden(true);
    this.options.host.setFocus(this.options.editor);
    this.options.requestRender();
  }

  private pauseCountdown(entry: PendingRequestEntry): void {
    if (entry.deadlineMs !== undefined) {
      entry.remainingTimeoutMs = Math.max(0, entry.deadlineMs - this.clock.now());
      entry.deadlineMs = undefined;
    }
    for (const timer of entry.timers ?? []) {
      this.clock.clearTimeout(timer);
      this.clock.clearInterval(timer);
    }
    entry.timers = [];
  }

  private resumeCountdown(entry: PendingRequestEntry, dialog: DialogComponent): void {
    if (!(dialog instanceof QuestionWizardDialog)) return;
    if (entry.remainingTimeoutMs === undefined) return;
    const remaining = entry.remainingTimeoutMs;
    entry.remainingTimeoutMs = undefined;
    this.startCountdown(entry, dialog, remaining);
  }

  /**
   * Writes the user's answer once, then settles locally. `store.settle` is the idempotence
   * ledger: after the answer this request is gone, so a later `serverRequest/resolved` or
   * `turn/completed` sweep finds nothing and never writes a second reply (J11).
   */
  private answer(entry: PendingRequestEntry, result: unknown): void {
    if (this.store.get(entry.requestId) === undefined) return; // Resolved while rendering.
    this.options.backend.answerServerRequest(entry.requestId, result);
    this.settleServerRequest(entry.requestId, { localOnly: true });
  }

  private presentNext(): void {
    if (this.active !== undefined) return;
    // A deferred dialog owns the deferred view: new arrivals queue behind it and the user
    // explicitly restores with `codex.defer-request` (`interaction-approvals-steer.md` §3).
    if (this.store.firstSuspended() !== undefined) return;
    const entry = this.store.first();
    if (entry === undefined) return;

    const dialog = this.createDialog(entry);
    if (dialog === undefined) {
      // Unparseable request: decline through the same idempotent settle path, never hang.
      this.answer(entry, declineResultFor(entry.kind));
      return;
    }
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
    if (this.interrupting) dialog.setInterrupting?.(true);
    this.startAutoResolution(entry, dialog);
  }

  /**
   * `item/tool/requestUserInput` carries `autoResolutionMs` but the server runs no timer
   * (`interaction-approvals-steer.md` §2.1): the client owns the deadline, shows the remaining
   * seconds and skips with the empty answers map when it expires.
   */
  private startAutoResolution(entry: PendingRequestEntry, dialog: DialogComponent): void {
    if (entry.kind !== "question" || !(dialog instanceof QuestionWizardDialog)) return;
    const totalMs = parseUserInputRequest(entry.params)?.autoResolutionMs ?? null;
    if (totalMs === null) return;
    this.startCountdown(entry, dialog, totalMs);
  }

  private startCountdown(entry: PendingRequestEntry, dialog: QuestionWizardDialog, totalMs: number): void {
    const deadline = this.clock.now() + Math.max(0, totalMs);
    entry.deadlineMs = deadline;
    const update = (): void => {
      const remaining = deadline - this.clock.now();
      dialog.setRemainingSeconds(remaining / 1000);
      if (remaining <= 0) this.answer(entry, emptyUserInputResult());
    };
    dialog.setRemainingSeconds(Math.max(0, totalMs) / 1000);
    entry.timers = [this.clock.setInterval(update, 1_000), this.clock.setTimeout(update, Math.max(0, totalMs))];
  }

  private createDialog(entry: PendingRequestEntry): DialogComponent | undefined {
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
      case "question": {
        const request = parseUserInputRequest(entry.params);
        if (request === undefined) return undefined;
        return new QuestionWizardDialog({
          ...shared,
          request,
          onAnswer: (result) => this.answer(entry, result),
        });
      }
      case "elicitation": {
        const request = parseElicitationRequest(entry.params);
        if (request === undefined || request.kind === "unsupported") return undefined;
        if (request.kind === "form") {
          return new ElicitationFormDialog({
            ...shared,
            request,
            onResult: (result) => this.answer(entry, result),
          });
        }
        return new ElicitationUrlDialog({
          ...shared,
          request,
          ...(this.options.openUrl === undefined ? {} : { openUrl: this.options.openUrl }),
          onResult: (result) => this.answer(entry, result),
        });
      }
    }
  }
}
