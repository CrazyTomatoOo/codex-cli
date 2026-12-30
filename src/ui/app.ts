import { randomUUID } from "node:crypto";

import {
  Container,
  Editor,
  Markdown,
  ScrollView,
  Spacer,
  TuiAltScreen,
  VStack,
  matchesKey,
  type Component,
  type EditorTheme,
  type OverlayHandle,
  type SelectListTheme,
  type Terminal,
  type TuiInputListener,
} from "@earendil-works/pi-tui";

import type {
  BackendClient,
  BackendEvent,
  SteerTurnInput,
  StreamItem,
  ThreadStartInfo,
} from "../backend/backend.js";
import { HistoryPager, type RestoreOutcome } from "../backend/history-pager.js";
import { InputQueue, type QueuedInput } from "../backend/input-queue.js";
import { isExpectedTurnMismatchError, isNoActiveTurnError, isNotSteerableError } from "../backend/request-errors.js";
import { SessionStore, type SessionNotice } from "../backend/session-store.js";
import { TurnTracker } from "../backend/turn-tracker.js";
import { buildUserInput } from "../backend/user-input.js";
import { type Clock, systemClock, type TimerId } from "../clock.js";
import { createMarkdownTheme } from "../render/markdown-theme.js";
import { type Palette, defaultPalette, dim } from "../render/styles.js";
import { AssistantMarkdownCard } from "./cards/assistant-markdown.js";
import { NoticeCard } from "./cards/notice-line.js";
import { TurnErrorCard } from "./cards/turn-error.js";
import { UserMessageCard } from "./cards/user-message.js";
import { Footer, type DensityPreset, type FooterActivity } from "./footer.js";
import { HistoryTimeline } from "./history-timeline.js";
import { InterruptGate, routeGlobalKey } from "./key-routing.js";
import { ConflictDialog, type ConflictChoice, type ConflictVariant } from "./overlays/conflict-dialog.js";
import { SessionPicker } from "./overlays/session-picker.js";
import { QueuePreviewBar } from "./queue-preview.js";
import { ReadOnlyBanner } from "./read-only-banner.js";
import { findSlashCommand, isQuitCommand, parseSlashCommand } from "./slash-commands.js";

/**
 * The TUI shell: assembly, input routing, streaming projection and shutdown ordering.
 *
 * Everything external is injected — the `Terminal` (a `MockTerminal` in tests) and the
 * `BackendClient` (a scripted fake in tests). This module never touches `process.stdout`
 * and never spawns anything.
 *
 * Shutdown order is frozen by `lifecycle-and-resume.md` §2.2: set the shutdown flag, clear
 * every timer, **restore the terminal first**, then let the backend terminate its process
 * group.
 */

export interface StartupNotice {
  readonly level: "warning" | "info";
  readonly text: string;
}

export interface CreateAppOptions {
  terminal: Terminal;
  backend: BackendClient;
  /** Snapshot of the Thread opened before the UI started. */
  threadInfo: ThreadStartInfo;
  cwd: string;
  packageVersion: string;
  clock?: Clock;
  /** Home directory used to shorten the cwd; defaults to `$HOME`. */
  homeDir?: string;
  gitBranch?: string | null;
  startupNotices?: readonly StartupNotice[];
  palette?: Palette;
  /** Window for the idle double-Ctrl+C exit, default 2000ms. */
  doubleCtrlCWindowMs?: number;
}

export interface AppExit {
  readonly code: number;
  readonly reason: string;
}

export interface App {
  /** Starts the TUI and resolves once shutdown has fully completed. */
  start(): Promise<AppExit>;
  /** Renders one frame synchronously (the public pi-tui test hook). */
  renderNow(): void;
  /** Rows of the last frame, ANSI included. */
  screenLines(): string[];
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 120;

export function createApp(options: CreateAppOptions): App {
  return new TuiApp(options);
}

class TuiApp implements App {
  private readonly options: CreateAppOptions;
  private readonly clock: Clock;
  private readonly palette: Palette;
  private readonly doubleCtrlWindowMs: number;
  private readonly tui: TuiAltScreen;
  private readonly editor: Editor;
  private readonly queue = new InputQueue();
  private readonly queuePreview: QueuePreviewBar;
  private readonly footer: Footer;
  private readonly timeline = new Container();
  private readonly scroll: ScrollView;
  private readonly exitPromise: Promise<AppExit>;
  private resolveExit: (exit: AppExit) => void = () => {};

  private unsubscribeBackend: (() => void) | undefined;
  private readonly session: SessionStore;
  private readonly pager: HistoryPager;
  private readonly readOnlyBanner: ReadOnlyBanner;
  private readonly userItems = new Set<string>();
  private readonly agentCards = new Map<string, AssistantMarkdownCard>();
  private readonly inProgressItems = new Set<string>();
  private readonly turns = new TurnTracker();
  private readonly pendingSteerCards = new Map<string, UserMessageCard>();
  private currentThread: ThreadStartInfo;
  private historyTimeline: HistoryTimeline | undefined;
  private readOnly = false;
  private pickerOverlay: OverlayHandle | undefined;
  private conflictOverlay: OverlayHandle | undefined;
  private switchingSession = false;
  private lastCtrlCAt: number | undefined;
  private readonly interruptGate: InterruptGate;
  private spinnerTimer: TimerId | undefined;
  private spinnerIndex = 0;
  private transient: string | null = null;
  private shuttingDown = false;
  private started = false;

  constructor(options: CreateAppOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.palette = options.palette ?? defaultPalette;
    this.doubleCtrlWindowMs = options.doubleCtrlCWindowMs ?? 2_000;
    this.interruptGate = new InterruptGate(this.clock);

    const info = options.threadInfo;
    this.currentThread = info;
    this.session = new SessionStore({ threadId: info.threadId, historyMode: info.historyMode });
    this.pager = new HistoryPager({ port: options.backend, store: this.session });
    this.readOnlyBanner = new ReadOnlyBanner();

    this.tui = new TuiAltScreen(options.terminal, false, undefined, {
      mouse: true,
      copyOnSelect: true,
      wheelScrollLines: "auto",
      scrollToEndIndicator: () => dim("↓ 回到底部"),
    });

    this.editor = new Editor(this.tui, buildEditorTheme(this.palette), { paddingX: 1 });
    this.editor.onSubmit = (text) => this.handleSubmit(text);
    this.queuePreview = new QueuePreviewBar({
      queue: this.queue,
      palette: this.palette,
      requestRender: () => this.requestRender(),
      onCancelFirst: () => {
        this.queue.removeFirst();
      },
      onClear: () => {
        this.queue.clear();
      },
      onSend: () => {
        this.sendQueuedNow();
      },
    });

    this.footer = new Footer(
      {
        model: info.model,
        reasoningEffort: info.reasoningEffort,
        approvalPolicy: info.approvalPolicy,
        sandbox: info.sandbox,
        cwd: info.cwd === "" ? options.cwd : info.cwd,
        homeDir: options.homeDir ?? process.env.HOME ?? "",
        branch: options.gitBranch ?? null,
        threadId: info.threadId,
        activity: "idle",
        density: "standard",
      },
    );

    this.scroll = new ScrollView(this.timeline, { follow: "end", primary: true, scrollbar: "always" });

    // `basis: "auto"` + `grow: 1` is load-bearing twice over: live frames hand the scroll
    // view the leftover height, while `tui.stop()` re-prints the document with intrinsic
    // sizing (the transcript must survive into the shell's scrollback). `shrink: 0` keeps
    // the chrome from being squeezed when the transcript overflows.
    const root = new VStack(
      [
        { component: this.scroll, basis: "auto", grow: 1 },
        { component: this.readOnlyBanner, basis: "auto", shrink: 0 },
        { component: this.queuePreview, basis: "auto", shrink: 0 },
        { component: new Spacer(1), basis: "auto", shrink: 0 },
        { component: this.editor, basis: "auto", shrink: 0 },
        { component: this.footer, basis: "auto", shrink: 0 },
      ],
      { gap: 0 },
    );

    this.tui.setLayoutRoot(root);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener(this.handleInput);

    this.exitPromise = new Promise<AppExit>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  start(): Promise<AppExit> {
    if (this.started) return this.exitPromise;
    this.started = true;

    this.unsubscribeBackend = this.options.backend.onEvent((event) => this.handleBackendEvent(event));

    const title = `codex-tui ${this.options.packageVersion} · ${this.options.cwd}`;
    try {
      this.options.terminal.setTitle(title);
    } catch {
      // Titles are cosmetic; a terminal without support must not break startup.
    }

    this.tui.start();
    for (const notice of this.options.startupNotices ?? []) this.tui.flash(notice.text);
    this.tui.requestRender();
    return this.exitPromise;
  }

  renderNow(): void {
    this.tui.renderNow();
  }

  screenLines(): string[] {
    return this.tui.getScreenLines();
  }

  // ── input ──────────────────────────────────────────────────────────────────

  /** Runs before focus forwarding, so Ctrl+C never reaches the Editor. */
  private readonly handleInput: TuiInputListener = (data) => {
    // Modal priority (#21 owns the full tree): while an overlay/picker holds focus, Esc and
    // Ctrl+C belong to that component's minimum-negative rule, not to the global slice.
    if (this.tui.hasOverlay()) {
      if (!matchesKey(data, "ctrl+c")) this.lastCtrlCAt = undefined;
      return undefined;
    }
    const result = routeGlobalKey(data, {
      activeTurnId: this.turns.activeTurnId,
      editorText: () => this.editor.getExpandedText().trim(),
      clearEditorText: () => {
        // Esc with text only clears the text: attachments (Chip bar, ticket #19) stay.
        this.editor.setText("");
        this.requestRender();
      },
      isAutocompleteOpen: () => this.editor.isShowingAutocomplete(),
      interruptActiveTurn: () => this.interruptActiveTurn(),
      queueInput: () => this.handleQueueKey(),
      idleCtrlC: () => this.handleIdleCtrlC(),
    });

    // Any key other than Ctrl+C breaks the "two consecutive presses" reading of the exit.
    if (!matchesKey(data, "ctrl+c")) this.lastCtrlCAt = undefined;
    // Scrolling is handled by pi-tui's viewport listener; check after the event dispatch so
    // an upward wheel/page key can prefetch older history at the new scroll position.
    if (this.historyTimeline !== undefined) {
      queueMicrotask(() => {
        if (!this.shuttingDown) this.historyTimeline?.maybePrefetch(this.scroll.scrollTop);
      });
    }
    return result;
  };

  private handleQueueKey(): void {
    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const text = this.editor.getExpandedText().trim();
    if (text === "") return;
    this.queue.enqueue({ text });
    this.editor.setText("");
    this.requestRender();
    this.flash(`已加入待发队列（${this.queue.size} 条）`);
  }

  private handleIdleCtrlC(): void {
    const now = this.clock.now();
    const isDouble = this.lastCtrlCAt !== undefined && now - this.lastCtrlCAt <= this.doubleCtrlWindowMs;

    if (isDouble) {
      this.lastCtrlCAt = undefined;
      this.requestShutdown(0, "ctrl-c");
      return;
    }
    this.lastCtrlCAt = now;
    this.flash("再按一次 Ctrl+C 退出");
  }

  /** The shared interrupt path for Esc (empty Editor) and Ctrl+C while a Turn runs. */
  private interruptActiveTurn(): void {
    const turnId = this.turns.activeTurnId;
    if (turnId === null) return;
    if (!this.interruptGate.shouldTrigger()) return;

    this.flash("正在中断当前 Turn…");
    void this.options.backend.interruptTurn(turnId).catch((error: unknown) => {
      // `-32600 no active turn to interrupt` means the turn already settled: not an error.
      if (isNoActiveTurnError(error)) return;
      this.flash(`中断失败：${messageOf(error)}`);
    });
  }

  private handleSubmit(raw: string): void {
    if (this.shuttingDown) return;
    const text = raw.trim();
    if (text === "") return;

    if (text.startsWith("/")) {
      this.handleSlashCommand(text);
      return;
    }

    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }

    if (this.turns.isRunning) {
      this.steer(text);
      return;
    }

    void this.startTurn(text);
  }

  private handleSlashCommand(text: string): void {
    const parsed = parseSlashCommand(text);
    if (!parsed) return;

    const spec = findSlashCommand(parsed.name);
    if (!spec) {
      this.flash(`未知命令：/${parsed.name}`);
      return;
    }
    if (isQuitCommand(spec.name)) {
      if (parsed.args.length === 0) this.requestShutdown(0, "slash-quit");
      return;
    }
    if (spec.name === "new") {
      void this.startNewSession();
      return;
    }
    if (spec.name === "resume") {
      this.handleResumeCommand(parsed.args);
      return;
    }
    if (spec.name === "fork") {
      void this.forkCurrentSession();
    }
  }

  // ── backend → UI ──────────────────────────────────────────────────────────

  private handleBackendEvent(event: BackendEvent): void {
    if (this.shuttingDown) return;

    switch (event.type) {
      case "turn-started":
        this.session.applyNotification("turn/started", {
          threadId: event.threadId,
          turn: { id: event.turnId, status: "inProgress", items: [], error: null, startedAt: null, completedAt: null },
        });
        this.noteTurnStarted(event.turnId);
        return;
      case "turn-completed":
        this.session.applyNotification("turn/completed", {
          threadId: event.threadId,
          turn: {
            id: event.turnId,
            status: event.status,
            items: [],
            error: event.errorMessage === undefined ? null : { message: event.errorMessage },
            startedAt: null,
            completedAt: null,
          },
        });
        this.handleTurnCompleted(event);
        return;
      case "item-started":
        this.projectLiveItem(event, "item/started");
        this.handleItemStarted(event.item);
        return;
      case "item-completed":
        this.projectLiveItem(event, "item/completed");
        this.handleItemCompleted(event.item);
        return;
      case "agent-message-delta":
        if (this.session.getTurn(event.turnId) !== undefined) {
          this.session.applyNotification("item/agentMessage/delta", {
            threadId: event.threadId,
            turnId: event.turnId,
            itemId: event.itemId,
            delta: event.delta,
          });
        }
        this.handleDelta(event.itemId, event.delta);
        return;
      case "warning":
        this.recordAndRenderNotice("warning", { message: event.message });
        return;
      case "error":
        // The terminal `turn/completed (failed)` frame owns the red card; until it lands,
        // keep one amber line instead of duplicating the same failure in two places.
        this.recordAndRenderNotice("error", { error: { message: event.message }, willRetry: event.willRetry });
        return;
      case "thread-status":
        return;
      case "thread-compacted":
        this.recordAndRenderNotice("thread/compacted", { threadId: event.threadId, turnId: event.turnId });
        return;
      case "reasoning-summary-part-added":
        this.applyToSession("item/reasoning/summaryPartAdded", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          summaryIndex: event.summaryIndex,
        });
        return;
      case "reasoning-summary-delta":
        this.applyToSession("item/reasoning/summaryTextDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          summaryIndex: event.summaryIndex,
          delta: event.delta,
        });
        return;
      case "reasoning-text-delta":
        this.applyToSession("item/reasoning/textDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          contentIndex: event.contentIndex,
          delta: event.delta,
        });
        return;
      case "command-output-delta":
        this.applyToSession("item/commandExecution/outputDelta", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          delta: event.delta,
        });
        return;
      case "file-change-patch-updated":
        this.applyToSession("item/fileChange/patchUpdated", {
          threadId: event.threadId,
          turnId: event.turnId,
          itemId: event.itemId,
          changes: event.changes,
        });
        return;
      case "plan-updated":
        this.applyToSession("turn/plan/updated", {
          threadId: event.threadId,
          turnId: event.turnId,
          explanation: event.explanation,
          plan: event.plan,
        });
        return;
      case "backend-exited":
        this.handleBackendExited(event.expected, event.code, event.signal);
        return;
    }
  }

  private handleTurnCompleted(event: Extract<BackendEvent, { type: "turn-completed" }>): void {
    if (!this.turns.noteCompleted(event.turnId)) return;
    this.transient = null;

    if (event.status === "interrupted") {
      for (const itemId of this.inProgressItems) this.agentCards.get(itemId)?.markInterrupted();
      this.inProgressItems.clear();
      this.stopSpinner();
      this.updateFooter({ activity: "idle", transient: null });
      this.queue.pause("interrupted");
      this.appendNotice("— Turn 已中断 —", dim);
    } else if (event.status === "failed") {
      this.inProgressItems.clear();
      this.stopSpinner();
      this.updateFooter({ activity: "idle", transient: null });
      this.queue.pause("failed");
      const details: string[] = [];
      if (event.errorDetails?.codexErrorInfo !== undefined) {
        details.push(`codexErrorInfo: ${event.errorDetails.codexErrorInfo}`);
      }
      if (event.errorDetails?.additionalDetails !== undefined) {
        details.push(`additionalDetails: ${event.errorDetails.additionalDetails}`);
      }
      this.appendToTimeline(
        new TurnErrorCard({
          message: `Turn 失败 · ${event.errorMessage ?? "未知错误"}`,
          details,
          palette: this.palette,
          requestRender: () => this.requestRender(),
          onRetry: () => this.flash("重试功能将在后续版本提供（ticket #25）"),
        }),
      );
    } else {
      this.inProgressItems.clear();
      if (this.turns.activeTurnId === null) this.stopSpinner();
      this.updateFooter({ activity: this.turns.activeTurnId === null ? "idle" : "running", transient: null });
      // Never overlap two starts: a still-in-flight `turn/start` waits for its own completion.
      if (this.queue.state === "running" && this.queue.size > 0 && !this.turns.isStarting) this.sendNextQueued();
    }
  }

  private handleItemStarted(item: StreamItem): void {
    switch (item.kind) {
      case "user-message": {
        const clientId = item.clientId;
        if (clientId !== undefined) {
          const optimistic = this.pendingSteerCards.get(clientId);
          if (optimistic !== undefined) {
            optimistic.markSent();
            this.pendingSteerCards.delete(clientId);
            this.userItems.add(item.id);
            this.requestRender();
            return;
          }
        }
        if (this.userItems.has(item.id)) return;
        this.userItems.add(item.id);
        this.appendToTimeline(new UserMessageCard(item.text, { palette: this.palette }));
        return;
      }
      case "agent-message": {
        const card = this.ensureAgentCard(item.id);
        if (item.text !== "") card.setText(item.text);
        this.inProgressItems.add(item.id);
        return;
      }
      case "other":
        return;
    }
  }

  private handleItemCompleted(item: StreamItem): void {
    switch (item.kind) {
      case "user-message": {
        // The optimistic/echo dedupe key is the protocol item id; the server always sends
        // `item/started` then `item/completed` for the same user message.
        if (!this.userItems.has(item.id)) this.handleItemStarted(item);
        return;
      }
      case "agent-message":
        this.ensureAgentCard(item.id).setText(item.text);
        this.inProgressItems.delete(item.id);
        return;
      case "other":
        return;
    }
  }

  private handleDelta(itemId: string, delta: string): void {
    if (this.transient !== null) {
      this.transient = null;
      this.updateFooter({ transient: null });
    }
    this.ensureAgentCard(itemId).append(delta);
  }

  private handleBackendExited(expected: boolean, code: number | null, signal: string | null): void {
    this.stopSpinner();
    this.inProgressItems.clear();
    this.turns.reset();
    this.transient = null;
    const reason = signal === null ? `code=${String(code)}` : `signal=${signal}`;
    this.appendNotice(
      expected ? "后端进程已退出" : `✗ 后端连接已断开（${reason}），会话已结束`,
      expected ? dim : this.palette.warn,
    );
    this.updateFooter({ activity: "idle", transient: null });
    this.requestShutdown(0, "backend-exited");
  }

  // ── timeline ──────────────────────────────────────────────────────────────

  private ensureAgentCard(itemId: string): AssistantMarkdownCard {
    const existing = this.agentCards.get(itemId);
    if (existing) return existing;

    const markdown = new Markdown("", 2, 0, createMarkdownTheme(this.palette));
    const card = new AssistantMarkdownCard({ markdown, requestRender: () => this.requestRender() });
    this.agentCards.set(itemId, card);
    this.appendToTimeline(card);
    return card;
  }

  private appendNotice(text: string, style: (value: string) => string): void {
    this.appendToTimeline(new NoticeCard(text, { style, palette: this.palette }));
  }

  /** Appends with the 1 blank line the timeline spec asks for between items. */
  private appendToTimeline(component: Component): void {
    if (this.timeline.children.length > 0) this.timeline.addChild(new Spacer(1));
    this.timeline.addChild(component);
    this.requestRender();
  }

  /** Removes a component plus the blank line `appendToTimeline` inserted before it. */
  private removeTimelineItem(component: Component): void {
    const index = this.timeline.children.indexOf(component);
    if (index < 0) return;
    const previous = index > 0 ? this.timeline.children[index - 1] : undefined;
    if (previous instanceof Spacer) this.timeline.removeChild(previous);
    this.timeline.removeChild(component);
    this.requestRender();
  }

  private async startTurn(
    text: string,
    options: { clientUserMessageId?: string; card?: UserMessageCard; queueItem?: QueuedInput } = {},
  ): Promise<void> {
    this.turns.beginStart();
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();

    try {
      const { turnId } = await this.options.backend.startTurn({
        text,
        ...(options.clientUserMessageId === undefined ? {} : { clientUserMessageId: options.clientUserMessageId }),
      });
      this.turns.endStart();
      this.noteTurnStarted(turnId);
      options.card?.markSent();
      this.scroll.scrollToEnd();
    } catch (error) {
      this.turns.endStart();
      this.stopSpinner();
      this.updateFooter({ activity: "idle" });
      if (options.card !== undefined && options.clientUserMessageId !== undefined) {
        this.pendingSteerCards.delete(options.clientUserMessageId);
        this.removeTimelineItem(options.card);
      }
      if (options.queueItem !== undefined) {
        this.queue.unshift(options.queueItem);
        this.queue.pause("send-failed");
        this.requestRender();
        this.flash(`待发消息发送失败：${messageOf(error)}`);
        return;
      }
      this.restoreDraft(text);
      this.appendNotice(`✗ 发送失败：${messageOf(error)}`, this.palette.error);
    }
  }

  private noteTurnStarted(turnId: string): void {
    if (this.shuttingDown) return;
    this.turns.noteStarted(turnId);
    this.updateFooter({ activity: "running", transient: null });
    this.startSpinner();
  }

  /** `turn/steer` for a running Turn; the source of truth for optimistic reconciliation. */
  private steer(text: string): void {
    if (this.readOnly) {
      this.flash("只读模式不可发送消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const expectedTurnId = this.turns.activeTurnId;
    if (expectedTurnId === null) {
      void this.startTurn(text);
      return;
    }

    const clientUserMessageId = randomUUID();
    const card = new UserMessageCard(text, {
      roleLabel: "你",
      palette: this.palette,
      steer: true,
      sending: true,
    });
    this.pendingSteerCards.set(clientUserMessageId, card);
    this.appendToTimeline(card);

    void this.sendSteer({ expectedTurnId, clientUserMessageId, input: buildUserInput(text) }, card, text, true);
  }

  /** One `turn/steer` attempt; a stale `expectedTurnId` is retried exactly once. */
  private async sendSteer(
    params: SteerTurnInput,
    card: UserMessageCard,
    text: string,
    mayRetry: boolean,
  ): Promise<void> {
    try {
      await this.options.backend.steerTurn(params);
      card.markSent();
      this.requestRender();
    } catch (error) {
      const latest = this.turns.activeTurnId;
      if (mayRetry && isExpectedTurnMismatchError(error) && latest !== null && latest !== params.expectedTurnId) {
        await this.sendSteer({ ...params, expectedTurnId: latest }, card, text, false);
        return;
      }
      if (isNotSteerableError(error)) {
        this.pendingSteerCards.delete(params.clientUserMessageId);
        this.removeTimelineItem(card);
        this.queue.enqueue({ text });
        this.requestRender();
        this.flash("本轮不可插话，已转为本轮结束后发送");
        return;
      }
      if (isNoActiveTurnError(error)) {
        if (this.turns.isStarting) {
          this.pendingSteerCards.delete(params.clientUserMessageId);
          this.removeTimelineItem(card);
          this.queue.enqueue({ text });
          this.requestRender();
          this.flash("当前 Turn 正在切换，已放入待发队列");
          return;
        }
        this.turns.clearActive();
        await this.startTurn(text, { clientUserMessageId: params.clientUserMessageId, card });
        return;
      }
      this.pendingSteerCards.delete(params.clientUserMessageId);
      this.removeTimelineItem(card);
      this.restoreDraft(text);
      this.flash(`插话失败：${messageOf(error)}`);
    }
  }

  /** Sends the queue head now (manual resume from the paused preview). */
  private sendQueuedNow(): void {
    if (this.turns.isRunning || this.turns.isStarting) {
      this.flash("当前 Turn 运行中，结束或中断后再发送待发消息");
      return;
    }
    this.sendNextQueued();
  }

  private sendNextQueued(): void {
    if (this.readOnly) {
      this.flash("只读模式不可发送待发消息（可输入 /resume 切换或 /fork 分叉）");
      return;
    }
    const item = this.queue.shift();
    if (item === undefined) return;
    this.queue.resume();
    void this.startTurn(item.text, { queueItem: item });
  }

  private restoreDraft(text: string): void {
    const current = this.editor.getText();
    if (current.trim() === "") {
      this.editor.setText(text);
    } else {
      this.editor.setText(`${text}\n${current}`);
    }
    this.requestRender();
  }

  /** Records one notification in the session store, then projects only its new notice(s). */
  private recordAndRenderNotice(method: string, params: unknown): void {
    const before = this.session.notices.length;
    this.session.applyNotification(method, params);
    for (const notice of this.session.notices.slice(before)) this.renderNotice(notice);
  }

  /**
   * The single live rendering path for store notices (`lifecycle-and-resume.md` §5.1):
   * warnings are amber lines, retry errors are the transient footer line (never a red card),
   * and compaction is a dim divider. `turn/completed` end states stay event-driven because
   * the store records them on the Turn itself.
   */
  private renderNotice(notice: SessionNotice): void {
    switch (notice.kind) {
      case "warning":
        this.appendNotice(`⚠ ${notice.text}`, this.palette.warn);
        return;
      case "error":
        this.transient = this.palette.warn(`⚠ ${notice.text}`);
        this.updateFooter({ transient: this.transient });
        return;
      case "compaction":
        this.appendNotice(`── ${notice.text} ──`, dim);
        return;
      case "info":
        this.appendNotice(notice.text, dim);
        return;
    }
  }

  /** Feeds one delta notification to the store only when it belongs to a live Turn. */
  private applyToSession(method: string, params: { threadId: string; turnId: string; [key: string]: unknown }): void {
    if (this.session.getTurn(params.turnId) === undefined) return;
    this.session.applyNotification(method, params);
  }

  private projectLiveItem(
    event: Extract<BackendEvent, { type: "item-started" | "item-completed" }>,
    method: "item/started" | "item/completed",
  ): void {
    if (this.session.getTurn(event.turnId) === undefined) return;
    const item = event.item;
    const raw =
      item.kind === "user-message"
        ? { type: "userMessage", id: item.id, clientId: null, content: [{ type: "text", text: item.text, text_elements: [] }] }
        : item.kind === "agent-message"
          ? { type: "agentMessage", id: item.id, text: item.text }
          : item.raw;
    if (raw === undefined) return;
    this.session.applyNotification(method, { threadId: event.threadId, turnId: event.turnId, item: raw });
  }

  // ── sessions ──────────────────────────────────────────────────────────────

  private guardSessionSwitch(): boolean {
    if (this.turns.activeTurnId === null) return true;
    this.flash("请先等待当前 Turn 完成或中断后再切换会话");
    return false;
  }

  private handleResumeCommand(args: readonly string[]): void {
    if (!this.guardSessionSwitch()) return;
    const threadId = args[0];
    if (threadId === undefined) this.openSessionPicker();
    else void this.restoreSession(threadId);
  }

  private openSessionPicker(): void {
    if (this.pickerOverlay !== undefined || this.switchingSession) return;
    const picker = new SessionPicker({
      port: this.options.backend,
      cwd: this.options.cwd,
      homeDir: this.options.homeDir ?? process.env.HOME ?? "",
      now: () => this.clock.now(),
      getRows: () => Math.max(8, Math.floor(this.options.terminal.rows * 0.72)),
      onSelect: (thread) => {
        this.closePicker();
        void this.restoreSession(thread.threadId);
      },
      onClose: () => this.closePicker(),
      requestRender: () => this.requestRender(),
      palette: this.palette,
    });
    this.pickerOverlay = this.tui.showOverlay(picker, {
      width: "82%",
      maxHeight: "72%",
      anchor: "center",
      margin: 1,
    });
    void picker.load().catch((error: unknown) => {
      this.flash(`读取会话列表失败：${messageOf(error)}`);
    });
    this.requestRender();
  }

  private closePicker(): void {
    const overlay = this.pickerOverlay;
    this.pickerOverlay = undefined;
    overlay?.hide();
    this.requestRender();
  }

  private async restoreSession(
    threadId: string,
    options: { modelProvider?: string | null } = {},
  ): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const outcome = await this.pager.restore(threadId, {
        ...(options.modelProvider === undefined ? {} : { modelProvider: options.modelProvider }),
        historyMode: this.currentThread.historyMode,
      });
      this.handleRestoreOutcome(outcome, threadId);
    } finally {
      this.switchingSession = false;
    }
  }

  private handleRestoreOutcome(outcome: RestoreOutcome, threadId: string): void {
    switch (outcome.kind) {
      case "restored": {
        const info = outcome.thread ?? { ...this.currentThread, threadId };
        this.adoptThread(info, false);
        this.resetTimeline();
        this.mountHistory();
        this.scroll.scrollToEnd();
        return;
      }
      case "writer-conflict":
        this.showConflictDialog("active-writer", threadId, outcome.message);
        return;
      case "provider-mismatch":
        this.showConflictDialog("provider-mismatch", threadId, outcome.message);
        return;
      case "legacy-unsupported":
        this.appendNotice(`⚠ ${outcome.message}`, this.palette.warn);
        this.flash(outcome.message);
        return;
      case "error":
        this.appendNotice(`✗ ${outcome.message}`, this.palette.error);
        return;
    }
  }

  private async startNewSession(): Promise<void> {
    if (!this.guardSessionSwitch() || this.switchingSession) return;
    this.switchingSession = true;
    try {
      const info = await this.options.backend.startThread();
      this.session.reset();
      this.adoptThread(info, false);
      this.resetTimeline();
      this.appendNotice("已新建会话", dim);
      this.scroll.scrollToEnd();
    } catch (error) {
      this.appendNotice(`✗ 新建会话失败：${messageOf(error)}`, this.palette.error);
    } finally {
      this.switchingSession = false;
    }
  }

  private async enterReadOnly(threadId: string): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const outcome = await this.pager.restore(threadId, {
        readOnly: true,
        historyMode: this.session.historyMode,
      });
      if (outcome.kind === "restored") {
        this.adoptThread({ ...this.currentThread, threadId }, true);
        this.resetTimeline();
        this.mountHistory();
        this.scroll.scrollToEnd();
        return;
      }
      this.handleRestoreOutcome(outcome, threadId);
    } finally {
      this.switchingSession = false;
    }
  }

  private async forkCurrentSession(): Promise<void> {
    if (!this.guardSessionSwitch()) return;
    await this.forkThreadAndEnter(this.currentThread.threadId);
  }

  private async forkThreadAndEnter(threadId: string): Promise<void> {
    if (this.switchingSession) return;
    this.switchingSession = true;
    try {
      const info = await this.options.backend.forkThread(threadId);
      const outcome = await this.pager.restore(info.threadId, {
        skipResume: true,
        historyMode: info.historyMode,
      });
      if (outcome.kind === "restored") {
        this.adoptThread(info, false);
        this.resetTimeline();
        this.mountHistory();
        this.appendNotice("已分叉为新会话，可继续对话", dim);
        this.scroll.scrollToEnd();
        return;
      }
      this.handleRestoreOutcome(outcome, info.threadId);
    } catch (error) {
      this.appendNotice(`✗ 分叉会话失败：${messageOf(error)}`, this.palette.error);
    } finally {
      this.switchingSession = false;
    }
  }

  private showConflictDialog(variant: ConflictVariant, threadId: string, message: string): void {
    if (this.conflictOverlay !== undefined) return;
    const dialog = new ConflictDialog({
      variant,
      message,
      palette: this.palette,
      onChoice: (choice) => {
        this.closeConflictDialog();
        this.handleConflictChoice(choice, threadId);
      },
    });
    this.conflictOverlay = this.tui.showOverlay(dialog, {
      width: "72%",
      maxHeight: "60%",
      anchor: "center",
      margin: 1,
    });
    this.requestRender();
  }

  private closeConflictDialog(): void {
    const overlay = this.conflictOverlay;
    this.conflictOverlay = undefined;
    overlay?.hide();
    this.requestRender();
  }

  private handleConflictChoice(choice: ConflictChoice, threadId: string): void {
    switch (choice) {
      case "fork":
        void this.forkThreadAndEnter(threadId);
        return;
      case "read-only":
        void this.enterReadOnly(threadId);
        return;
      case "retry":
        void this.restoreSession(threadId, { modelProvider: this.currentModelProvider() });
        return;
      case "cancel":
        this.flash("已取消恢复");
        return;
    }
  }

  private currentModelProvider(): string | null {
    return this.currentThread.modelProvider ?? this.options.threadInfo.modelProvider ?? null;
  }

  private adoptThread(info: ThreadStartInfo, readOnly: boolean): void {
    this.currentThread = info;
    this.readOnly = readOnly;
    this.readOnlyBanner.setEnabled(readOnly);
    this.session.setThread({
      threadId: info.threadId,
      historyMode: info.historyMode,
      mode: readOnly ? "read-only" : "writable",
    });
    this.footer.update({
      model: info.model,
      reasoningEffort: info.reasoningEffort,
      approvalPolicy: info.approvalPolicy,
      sandbox: info.sandbox,
      cwd: info.cwd === "" ? this.options.cwd : info.cwd,
      threadId: info.threadId,
      activity: "idle",
      transient: null,
    });
    this.requestRender();
  }

  private resetTimeline(): void {
    this.timeline.clear();
    this.userItems.clear();
    this.agentCards.clear();
    this.inProgressItems.clear();
    this.pendingSteerCards.clear();
    this.queue.clear();
    this.historyTimeline = undefined;
    this.turns.reset();
    this.stopSpinner();
    this.transient = null;
    this.requestRender();
  }

  private mountHistory(): void {
    this.timeline.clear();
    const timeline = new HistoryTimeline({
      store: this.session,
      pager: this.pager,
      palette: this.palette,
      scroll: () => this.scroll,
      requestRender: () => this.requestRender(),
      toast: (message) => this.flash(message),
    });
    this.historyTimeline = timeline;
    this.timeline.addChild(timeline);
    this.requestRender();
  }

  // ── rendering state ───────────────────────────────────────────────────────

  private startSpinner(): void {
    if (this.spinnerTimer !== undefined || this.shuttingDown) return;
    const tick = (): void => {
      if (this.shuttingDown) return;
      this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
      this.updateFooter({ spinner: SPINNER_FRAMES[this.spinnerIndex] ?? "⠋" });
      this.spinnerTimer = this.clock.setTimeout(tick, SPINNER_INTERVAL_MS);
    };
    this.spinnerTimer = this.clock.setTimeout(tick, SPINNER_INTERVAL_MS);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer === undefined) return;
    this.clock.clearTimeout(this.spinnerTimer);
    this.spinnerTimer = undefined;
  }

  private updateFooter(patch: Partial<{ transient: string | null; activity: FooterActivity; spinner: string; density: DensityPreset }>): void {
    this.footer.update(patch);
    this.requestRender();
  }

  private requestRender(): void {
    if (this.shuttingDown) return;
    this.tui.requestRender();
  }

  private flash(message: string): void {
    if (this.shuttingDown) return;
    this.tui.flash(message);
  }

  // ── shutdown ──────────────────────────────────────────────────────────────

  private requestShutdown(code: number, reason: string): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.stopSpinner();
    this.pickerOverlay = undefined;
    this.conflictOverlay = undefined;

    // 1. Restore the terminal *first*: the alt screen, cursor and mouse modes are the
    //    user's terminal, and a wedged backend must never keep it hostage.
    try {
      this.tui.stop();
    } catch {
      // If restoring throws we still must terminate the backend below.
    }

    // 2. Then terminate the backend (stdin EOF → group SIGTERM → group SIGKILL) and resolve.
    void (async () => {
      try {
        await this.options.backend.shutdown();
      } catch {
        // Shutdown is best effort; the supervisor's exit hook is the last line of defence.
      } finally {
        if (this.unsubscribeBackend) {
          this.unsubscribeBackend();
          this.unsubscribeBackend = undefined;
        }
        this.resolveExit({ code, reason });
      }
    })();
  }
}

function buildEditorTheme(palette: Palette): EditorTheme {
  const selectList: SelectListTheme = {
    selectedPrefix: palette.accent,
    selectedText: (text) => palette.accent(text),
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
  };
  return { borderColor: (text) => palette.border(text), selectList };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
